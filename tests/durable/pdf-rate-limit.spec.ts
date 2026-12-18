import { test, expect } from '@playwright/test';
import { E2E_USERS, E2E_PASSWORD, login, getUserIdByUsername, seedPrintableOrder, cleanupPrintableOrderStressFixture } from '../e2e/_helpers';
import { withSupplyChainDb } from '../e2e/_supply-chain-fixtures';
import { assertDurableEnvironment } from './_helpers';

// 只取消本用例打印样单留下的排队 PDF，保留任务记录。
async function cancelPendingFixturePdfs(orderId: string) {
  if (!/^e2e-vr-/.test(orderId)) throw new Error('Expected an isolated print fixture');
  await withSupplyChainDb((db) => db.query(`UPDATE "BackgroundJob"
    SET status='CANCELLED', "finishedAt"=NOW(), "updatedAt"=NOW(), "lastErrorCode"='E2eFixtureReset'
    WHERE type='ORDER_PDF' AND status='PENDING' AND "lockedBy" IS NULL AND payload->>'orderId'=$1`, [orderId]));
}

test('参数名大小写不同的任务编号不能当作任务查询，请求被拒绝且不新建 PDF 任务', async ({ page }) => {
  test.setTimeout(90_000);
  assertDurableEnvironment();
  await cleanupPrintableOrderStressFixture();
  const fixture = await seedPrintableOrder({ submitterId: await getUserIdByUsername(E2E_USERS.sales.username), designCount: 1 });
  await cancelPendingFixturePdfs(fixture.orderId);
  const countJobs = async () => (await withSupplyChainDb((db) => db.query<{ count: string }>(
    `SELECT COUNT(*)::text AS count FROM "BackgroundJob" WHERE type='ORDER_PDF' AND payload->>'orderId'=$1`, [fixture.orderId]))).rows[0].count;
  try {
    await login(page, { from: `/orders/${fixture.orderId}`, username: E2E_USERS.owner.username, password: E2E_PASSWORD });
    const before = await countJobs();
    for (const name of ['JOBID', 'jobid', 'JobId']) {
      const response = await page.request.get(`/api/orders/${fixture.orderId}/pdf?${name}=e2e-job&regenerate=1`);
      expect(response.status()).toBe(400);
      expect(await response.json()).toEqual({ error: 'Invalid job id' });
    }
    expect(await countJobs()).toBe(before);
  } finally {
    await cancelPendingFixturePdfs(fixture.orderId);
    await cleanupPrintableOrderStressFixture();
  }
});

test('反向代理对状态查询返回 429 时，等待页放慢查询、保留原页并继续查询同一任务', async ({ page }) => {
  test.setTimeout(150_000);
  assertDurableEnvironment();
  await cleanupPrintableOrderStressFixture();
  const fixture = await seedPrintableOrder({ submitterId: await getUserIdByUsername(E2E_USERS.sales.username), designCount: 1 });
  await cancelPendingFixturePdfs(fixture.orderId);
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  try {
    await login(page, { from: `/orders/${fixture.orderId}`, username: E2E_USERS.owner.username, password: E2E_PASSWORD });
    const path = `/api/orders/${fixture.orderId}/pdf`;
    // 模拟 Nginx limit_req：前三次状态查询返回 Nginx 的 429 页面，之后放行到应用。
    const statusRequests: string[] = [];
    await page.route((url) => url.pathname === path && url.searchParams.get('status') === '1', async (route) => {
      statusRequests.push(route.request().url());
      if (statusRequests.length <= 3) {
        await route.fulfill({ status: 429, contentType: 'text/html', body: '<html><body><h1>429 Too Many Requests</h1><hr><center>nginx</center></body></html>' });
      } else {
        await route.continue();
      }
    });
    // 本用例不启动 HEAVY 进程：任务停在队列中，等待页绑定该任务并定期查询。
    expect((await page.goto(`${path}?regenerate=1`))?.status()).toBe(503);
    await expect(page.getByText('错误码：PDF_WORKER_UNAVAILABLE')).toBeVisible();
    const waitingUrl = page.url();
    const job = await withSupplyChainDb(async (db) => (await db.query<{ id: string }>(
      `SELECT id FROM "BackgroundJob" WHERE type='ORDER_PDF' AND status='PENDING' AND payload->>'orderId'=$1`, [fixture.orderId])).rows);
    expect(job).toHaveLength(1);

    // 三次 429 之后仍会发出第四次查询，并由应用正常应答。
    const answered = page.waitForResponse((response) => new URL(response.url()).searchParams.get('status') === '1'
      && response.status() === 503, { timeout: 60_000 });
    expect((await answered).status()).toBe(503);
    expect(statusRequests.length).toBeGreaterThanOrEqual(4);
    expect(statusRequests.every((url) => new URL(url).searchParams.get('jobId') === job[0].id)).toBe(true);
    expect(page.url()).toBe(waitingUrl);
    await expect(page.locator('main')).toHaveAttribute('aria-busy', 'true');
    await expect(page.getByText('暂时无法查询生成结果')).toHaveCount(0);
    await expect(page.getByRole('link', { name: '网页打印', exact: true })).toHaveAttribute('href', `/print/orders/${fixture.orderId}?autoprint=1`);
    expect(errors).toEqual([]);
  } finally {
    await cancelPendingFixturePdfs(fixture.orderId);
    await cleanupPrintableOrderStressFixture();
  }
});

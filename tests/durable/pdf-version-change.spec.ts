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

async function queueOrderPdf(page: import('@playwright/test').Page, orderId: string): Promise<string> {
  const queued = await page.request.get(`/api/orders/${orderId}/pdf?regenerate=1`);
  // 本用例不启动 HEAVY 进程：任务停在队列中，页面返回排队或服务未就绪。
  expect([202, 503]).toContain(queued.status());
  return withSupplyChainDb(async (db) => {
    const rows = await db.query<{ id: string }>(
      `SELECT id FROM "BackgroundJob"
       WHERE type='ORDER_PDF' AND status='PENDING' AND payload->>'orderId'=$1`, [orderId]);
    expect(rows.rows).toHaveLength(1);
    return rows.rows[0].id;
  });
}

async function expectVersionChanged(page: import('@playwright/test').Page, orderId: string, jobId: string) {
  const path = `/api/orders/${orderId}/pdf`;
  const status = await page.request.get(`${path}?jobId=${jobId}&status=1`);
  expect(status.status()).toBe(409);
  expect(await status.json()).toMatchObject({ state: 'failed', code: 'PDF_VERSION_CHANGED', retryUrl: `${path}?regenerate=1` });
  const response = await page.goto(`${path}?jobId=${jobId}`);
  expect(response?.status()).toBe(409);
  await expect(page.getByRole('heading', { name: '工单内容已更新' })).toBeVisible();
  await expect(page.getByText('错误码：PDF_VERSION_CHANGED')).toBeVisible();
  await expect(page.getByRole('link', { name: '立即重试', exact: true })).toHaveAttribute('href', `${path}?regenerate=1`);
  // 旧任务保持排队，不改成失败，也不交付旧内容。
  const job = await withSupplyChainDb((db) => db.query<{ status: string }>('SELECT status::text FROM "BackgroundJob" WHERE id=$1', [jobId]));
  expect(job.rows[0]?.status).toBe('PENDING');
}

test('排队期间工单升版或内容变化后，查询原任务提示重新生成当前内容', async ({ page }) => {
  test.setTimeout(120_000);
  assertDurableEnvironment();
  await cleanupPrintableOrderStressFixture();
  const fixture = await seedPrintableOrder({ submitterId: await getUserIdByUsername(E2E_USERS.sales.username), designCount: 1 });
  await cancelPendingFixturePdfs(fixture.orderId);
  try {
    await login(page, { from: `/orders/${fixture.orderId}`, username: E2E_USERS.owner.username, password: E2E_PASSWORD });

    const upgraded = await queueOrderPdf(page, fixture.orderId);
    const bumped = await withSupplyChainDb((db) => db.query<{ workOrderVersion: number }>(
      'UPDATE "Order" SET "workOrderVersion"="workOrderVersion"+1 WHERE id=$1 RETURNING "workOrderVersion"', [fixture.orderId]));
    expect(bumped.rows[0]?.workOrderVersion).toBeGreaterThan(1);
    await expectVersionChanged(page, fixture.orderId, upgraded);
    await cancelPendingFixturePdfs(fixture.orderId);

    // 同一版本内打印内容变化（备注）同样按工单已更新处理。
    const edited = await queueOrderPdf(page, fixture.orderId);
    await withSupplyChainDb((db) => db.query(
      `UPDATE "Order" SET remark=COALESCE(remark, '') || '（交期已沟通）' WHERE id=$1`, [fixture.orderId]));
    await expectVersionChanged(page, fixture.orderId, edited);
  } finally {
    await cancelPendingFixturePdfs(fixture.orderId);
    await cleanupPrintableOrderStressFixture();
  }
});

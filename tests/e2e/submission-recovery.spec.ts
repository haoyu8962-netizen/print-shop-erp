import { expect, test, type Page, type Request } from '@playwright/test';
import { requireReleasePrerequisite } from './release-prerequisite';
import { E2E_PASSWORD, E2E_USERS, login, seedE2eProductionOperationFixture, withDb } from './_helpers';

const UNKNOWN = '没有收到处理结果，内容已保留。可能已经保存，请先核对再重试。';
const EXPIRED = '登录已过期，内容已保留。';
const worker = E2E_USERS.workerHandPress!;

/** 让提交得不到处理结果；返回恢复正常的方法。 */
const failures: Array<{ name: string; message: string; start: (page: Page) => Promise<() => Promise<void>> }> = [
  { name: '断网', message: UNKNOWN, start: async (page) => {
    await page.context().setOffline(true);
    return () => page.context().setOffline(false);
  } },
  { name: '网关错误', message: UNKNOWN, start: async (page) => {
    await page.route('**/worker/tasks/**', (route) => route.request().method() === 'POST'
      ? route.fulfill({ status: 502, contentType: 'text/html', body: '<h1>502</h1>' }) : route.fallback());
    return () => page.unroute('**/worker/tasks/**');
  } },
  { name: '登录过期', message: EXPIRED, start: async (page) => {
    const cookies = await page.context().cookies();
    await page.context().clearCookies();
    return () => page.context().addCookies(cookies);
  } },
  { name: '已记录但响应丢失', message: UNKNOWN, start: async (page) => {
    await page.route('**/worker/tasks/**', async (route) => {
      if (route.request().method() !== 'POST') return route.fallback();
      await route.fetch();
      await route.abort('connectionreset');
    });
    return () => page.unroute('**/worker/tasks/**');
  } },
];

test('师傅扫码报工没有收到处理结果时保留填写的数量，恢复后再次提交只记一次', async ({ page }) => {
  test.setTimeout(180_000);
  const seeded = await seedE2eProductionOperationFixture();
  if (!seeded.ready) {
    requireReleasePrerequisite(seeded.reason);
    test.skip(true, seeded.reason);
    return;
  }
  const { operationId } = seeded.fixture;
  const reports = () => withDb(async (db) => Number((await db.query<{ count: string }>(
    'SELECT count(*) FROM "ProductionReport" WHERE "operationId"=$1', [operationId])).rows[0]!.count));
  const before = await reports();
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));

  await login(page, { from: `/worker/tasks/${operationId}`, username: worker.username, password: E2E_PASSWORD });
  await expect(page).toHaveURL(/reportBatch=\d+$/);
  const quantity = page.getByRole('spinbutton', { name: '本次合格完成数', exact: true });
  const defect = page.getByRole('spinbutton', { name: '不良数', exact: true });
  const submit = async () => {
    await page.getByRole('button', { name: '提交扫码报工', exact: true }).click();
    await page.getByRole('button', { name: '确认报工', exact: true }).click();
  };
  await quantity.fill('1');
  await page.getByRole('spinbutton', { name: '本次工单件数进度', exact: true }).fill('0');
  await defect.fill('2');

  for (const { name, message, start } of failures) {
    await test.step(name, async () => {
      const recover = await start(page);
      // 上一步的提示在等待期间仍显示，以会话查询结束作为本次提交处理完毕的依据。
      const isSessionCheck = (request: Request) => request.url().endsWith('/api/auth/session');
      const settled = Promise.race([
        page.waitForEvent('requestfinished', isSessionCheck), page.waitForEvent('requestfailed', isSessionCheck),
      ]);
      await submit();
      await settled;
      await expect(page.getByRole('button', { name: '提交扫码报工', exact: true })).toBeEnabled();
      await expect(page.getByRole('alert').filter({ hasText: message })).toBeVisible();
      await expect(page.getByRole('link', { name: '在新标签页打开登录页', exact: true })).toHaveAttribute('target', '_blank');
      await expect(quantity).toHaveValue('1');
      await expect(defect).toHaveValue('2');
      await recover();
    });
  }
  expect(await reports()).toBe(before + 1);

  await submit();
  await expect(page.getByRole('status').filter({ hasText: '这一批已经记录过，本次没有重复计入' })).toBeVisible();
  expect(await reports()).toBe(before + 1);
  expect(errors).toEqual([]);
});

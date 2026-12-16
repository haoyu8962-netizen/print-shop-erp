import { expect, test, type Page } from '@playwright/test';
import { prepareScanProduction } from './_assigned-production';
import { E2E_PASSWORD, E2E_USERS, login, withDb } from './_helpers';

type ScanOrder = { orderId: string; orderNo: string; foilId: string; packId: string };

const MACHINE = E2E_USERS.workerHandPress!.username;
const PACKER = E2E_USERS.workerPacker!.username;

/** 烫金与包装各一道工序的 1,000 个工单，每袋 10 个；脚本正文可用 order、machine、packer。 */
function prepareOrder<T = ScanOrder>(then: string): T {
  return prepareScanProduction<T>(`
    const account = async username => ({ ...(await db.user.findUniqueOrThrow({ where: { username }, select: { id: true } })), role: 'WORKER' });
    const machine = await account('${MACHINE}');
    const packer = await account('${PACKER}');
    const released = await facts.releasedScanOrder([{ foilColors: ['亚金'], quantity: 1000, mode: 'SINGLE_STYLE', unitsPerPackage: 10 }]);
    const order = { orderId: released.orderId, orderNo: released.orderNo, foilId: released.operations.foiling[0].id, packId: released.operations.packing[0].id };
    ${then}
    return order;
  `);
}

async function openOrder(page: Page, orderId: string) {
  await page.goto(`/worker/orders/${orderId}`);
  await expect(page.getByRole('heading', { name: '工序工单', exact: true })).toBeVisible();
}

test('暂停的旧扫码工单从工单、扫码和旧地址都能看到只读进度，恢复前不能报工', async ({ page }) => {
  test.setTimeout(180_000);
  const order = prepareOrder('await facts.report(order.foilId, machine, 400, 400); await facts.hold(order.orderId);');
  await login(page, { from: '/worker/tasks', username: MACHINE, password: E2E_PASSWORD });

  await openOrder(page, order.orderId);
  await page.getByRole('link', { name: /局部烫金/ }).click();
  await expect(page).toHaveURL(`/worker/tasks/${order.foilId}`);
  await expect(page.getByRole('heading', { name: '工序进度' })).toBeVisible();
  await expect(page.getByText('工单已暂停，恢复生产后才能报工。')).toBeVisible();
  await expect(page.locator('dt').filter({ hasText: /^合格完成$/ }).locator('..').locator('dd')).toHaveText('400');
  await expect(page.getByRole('button', { name: '提交扫码报工' })).toHaveCount(0);

  // 扫码回到工单页说明暂停原因，直接打开工序的旧码仍显示进度。
  await page.goto(`/wo/${order.orderNo}?v=1`);
  await expect(page).toHaveURL(`/worker/orders/${order.orderId}`);
  await expect(page.getByText('工单已暂停，恢复生产后才能报工。')).toBeVisible();
  await expect(page.getByRole('link', { name: /局部烫金.*查看进度/ })).toBeVisible();
  await expect(page.getByText('进入报工')).toHaveCount(0);
  await page.goto(`/wo/${order.orderNo}?v=1&task=${order.foilId}`);
  await expect(page).toHaveURL(`/worker/tasks/${order.foilId}`);
  await expect(page.getByRole('heading', { name: '工序进度' })).toBeVisible();
  const reports = await withDb(async db => (await db.query('SELECT id FROM "ProductionReport" WHERE "operationId"=$1', [order.foilId])).rowCount);
  expect(reports).toBe(1);
});

test('发货结算后，已完成工序仍可查看进度', async ({ page }) => {
  test.setTimeout(180_000);
  const order = prepareOrder<ScanOrder & { status: string }>(`
    await facts.report(order.foilId, machine, 1000, 1000);
    await facts.report(order.packId, packer, 100, 1000);
    order.status = await facts.shipAndSettle(order.orderId);`);
  expect(order.status).toBe('SETTLED');
  await login(page, { from: '/worker/tasks', username: PACKER, password: E2E_PASSWORD });

  await openOrder(page, order.orderId);
  await page.getByText('已完成工序 · 1').click();
  await page.getByRole('link', { name: /包装组 #1.*查看进度/ }).click();
  await expect(page).toHaveURL(`/worker/tasks/${order.packId}`);
  await expect(page.locator('dt').filter({ hasText: /^合格完成$/ }).locator('..').locator('dd')).toHaveText('100');
  await expect(page.getByText('工单已结算，不再接收报工。')).toBeVisible();

  await page.goto(`/wo/${order.orderNo}?v=1`);
  await expect(page).toHaveURL(`/worker/orders/${order.orderId}`);
  await expect(page.getByText('工单已结算，不再接收报工。')).toBeVisible();
});

test('正常下发的工单仍可从工单和扫码进入报工', async ({ page }) => {
  test.setTimeout(180_000);
  const order = prepareOrder('');
  await login(page, { from: '/worker/tasks', username: MACHINE, password: E2E_PASSWORD });
  await openOrder(page, order.orderId);
  await page.getByRole('link', { name: /局部烫金.*进入报工/ }).click();
  await expect(page).toHaveURL(`/worker/tasks/${order.foilId}?reportBatch=0`);
  await expect(page.getByRole('button', { name: '提交扫码报工' })).toBeVisible();
  await page.goto(`/wo/${order.orderNo}?v=1`);
  await expect(page).toHaveURL(`/worker/tasks/${order.foilId}?reportBatch=0`);
});

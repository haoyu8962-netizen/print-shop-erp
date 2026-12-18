import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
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

test('装盒任务从工单、报工到工资明细和导出都按盒显示', async ({ page, browser }) => {
  test.setTimeout(240_000);
  // 统一工价没有装盒价，打包师傅使用自己的装盒工价每盒 0.50 元。
  const order = prepareScanProduction<{ orderId: string; packId: string; packerId: string }>(`
    const account = await db.user.findUniqueOrThrow({ where: { username: '${PACKER}' } });
    const packer = await facts.newPacker('装盒师傅');
    await db.user.update({ where: { id: packer.id }, data: { password: account.password } });
    const released = await facts.releasedScanOrder([{ foilColors: ['亚金'], quantity: 80, mode: 'BOX_TACTILE', unitsPerPackage: 8 }]);
    return { orderId: released.orderId, packId: released.operations.packing[0].id, packerId: packer.id };
  `);
  await login(page, { from: '/worker/tasks', username: order.packerId, password: E2E_PASSWORD });
  await openOrder(page, order.orderId);
  const card = page.getByRole('link', { name: /包装组 #1/ });
  await expect(card).toContainText('每盒 8 个');
  await expect(card).toContainText('剩余 10 盒');
  await card.click();
  await expect(page).toHaveURL(`/worker/tasks/${order.packId}?reportBatch=0`);
  const main = page.getByRole('main');
  await expect(page.getByRole('heading', { name: '打包装盒 · 包装组 #1', exact: true })).toBeVisible();
  await expect(main).toContainText('剩余 10 盒');
  await expect(main).toContainText('每盒 8 个');
  await expect(main).toContainText('合格完成数填盒数');
  await expect(main).not.toContainText('袋');
  await page.getByRole('spinbutton', { name: '本次合格完成数', exact: true }).fill('1');
  await page.getByRole('spinbutton', { name: '本次工单件数进度', exact: true }).fill('8');
  await page.getByRole('button', { name: '提交扫码报工', exact: true }).click();
  const review = page.getByRole('region', { name: '核对本次报工' });
  await expect(review).toContainText('打包装盒');
  await expect(review).toContainText('合格完成数：1 盒');
  await expect(review).toContainText('工单件数进度：8 个');
  await page.getByRole('button', { name: '确认报工', exact: true }).click();
  await expect(page.getByRole('status')).toContainText('已记录本次报工，计件金额');
  const report = await withDb(async db => (await db.query<{ id: string; unit: string; qty: string; amount: string; day: string }>(
    `SELECT id, unit::text, "reportedCompletedQty"::int::text AS qty, amount::text, to_char("reportedAt" AT TIME ZONE 'Asia/Shanghai', 'YYYY-MM-DD') AS day
       FROM "ProductionReport" WHERE "operationId"=$1`, [order.packId])).rows);
  expect(report).toMatchObject([{ unit: 'PER_BOX', qty: '1', amount: '0.50' }]);
  await page.goto(`/worker/reports/${report[0]!.id}`);
  await expect(page.getByRole('main')).toContainText('打包装盒');

  // 只锁定这名师傅的当天工资。
  const day = report[0]!.day;
  const { settlementId } = prepareScanProduction<{ settlementId: string }>(`
    await lockDay('${order.packerId}', '${day}', new Date(Date.parse('${day}T00:00:00+08:00') + 25 * 3_600_000));
    const row = await db.pieceworkSettlement.findFirstOrThrow({ where: { reporterId: '${order.packerId}' } });
    return { settlementId: row.id };
  `);
  await page.goto(`/worker/salary/${settlementId}`);
  await expect(page.getByRole('main')).toContainText('打包装盒');
  await expect(page.getByRole('main')).toContainText('计薪 1 盒');

  const context = await browser.newContext({ baseURL: test.info().project.use.baseURL });
  try {
    const admin = await context.newPage();
    await login(admin, { from: `/owner/salary/piecework/${settlementId}` });
    const row = admin.getByRole('region', { name: '计件结算报工明细' }).getByRole('row').nth(1);
    await expect(row).toContainText('打包装盒');
    await expect(row).toContainText('1 盒');
    await expect(row).not.toContainText('PER_BOX');
    const response = await context.request.get(`/api/salary/piecework-settlements/export?from=${day}&to=${day}&workerId=${order.packerId}`);
    expect(response.status()).toBe(200);
    const file = test.info().outputPath('settlement.xlsx');
    writeFileSync(file, await response.body());
    const detail = execFileSync('unzip', ['-p', file, 'xl/worksheets/sheet2.xml'], { encoding: 'utf8' });
    const cells = [...detail.matchAll(/<row[^>]*>(.*?)<\/row>/g)].map(line => line[1]!).find(line => line.includes(report[0]!.id))!;
    expect(cells).toContain('>打包装盒<');
    expect(cells).toContain('>盒<');
    expect(cells).toContain('<v>0.5</v>');
  } finally {
    await context.close();
  }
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

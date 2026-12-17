import { readFile } from 'node:fs/promises';
import { expect, test, type Page } from '@playwright/test';
import { readWorkbookSheets } from '../durable/_xlsx';
import { prepareAssignedProduction } from './_assigned-production';
import { E2E_PASSWORD, E2E_USERS, login, withDb } from './_helpers';

/** 其他套件不使用的日期。 */
const WORK_DAY = '2026-12-04';

/** 在工单列表按当前筛选导出，下载后读出各工作表。 */
async function exportFiltered(page: Page, count: number) {
  await page.getByRole('button', { name: '导出工单', exact: true }).click();
  const panel = page.getByRole('dialog', { name: '导出工单', exact: true });
  await panel.getByRole('button', { name: `导出筛选结果（${count} 条）`, exact: true }).click();
  await expect(panel.getByText('导出已生成。', { exact: true })).toBeVisible({ timeout: 30_000 });
  const newest = panel.getByRole('list', { name: '最近导出记录' }).getByRole('listitem').first();
  await expect(newest).toContainText(`${count} 张工单`);
  const downloaded = page.waitForEvent('download');
  await newest.getByRole('button', { name: '下载', exact: true }).click();
  const download = await downloaded;
  expect(await download.failure()).toBeNull();
  return readWorkbookSheets(await readFile(await download.path()));
}

test('待补录提成的筛选结果可以导出，文件内工单与列表一致', async ({ page }) => {
  test.setTimeout(150_000);
  const orders = prepareAssignedProduction<{ salesId: string; pendingId: string; pendingOrderNo: string }>(`
    const [pending, paid] = [await facts.releasedOrder([await facts.newWorker()], '${WORK_DAY}'), await facts.releasedOrder([await facts.newWorker()], '${WORK_DAY}')];
    await db.productionJob.update({ where: { id: pending.jobs[0].id }, data: { manualPricing: true } });
    for (const order of [pending, paid]) await facts.register(order.jobs[0].id, 'BACKFILL', '${WORK_DAY}');
    return { salesId: facts.sales.id, pendingId: pending.orderId, pendingOrderNo: (await db.order.findUniqueOrThrow({ where: { id: pending.orderId } })).orderNo };
  `);
  await login(page, { from: `/orders?queue=all&submitterId=${orders.salesId}`, username: E2E_USERS.owner!.username, password: E2E_PASSWORD });
  const list = page.getByRole('list', { name: '管理端工单列表', exact: true }).locator(':scope > li');
  await expect(list).toHaveCount(2);
  await page.getByRole('link', { name: '待补录提成', exact: true }).first().click();
  await expect(page).toHaveURL(/pendingWages=yes/);
  await expect(list).toHaveCount(1);
  await expect(list).toHaveAttribute('data-order-id', orders.pendingId);

  const sheets = await exportFiltered(page, 1);
  expect(sheets['工单']!.map((row) => row['工单号'])).toEqual([orders.pendingOrderNo]);
  const saved = await withDb((db) => db.query<{ status: string; matchedOrderCount: number; filters: unknown }>(
    'SELECT status::text, "matchedOrderCount", filters FROM "OrderExport" ORDER BY "createdAt" DESC LIMIT 1'));
  expect(saved.rows[0]).toMatchObject({ status: 'READY', matchedOrderCount: 1, filters: { scope: 'filtered' } });
});

test('单人派工并已登记完成的工单导出时列出负责师傅、完成数量和完成时间', async ({ page }) => {
  test.setTimeout(150_000);
  const order = prepareAssignedProduction<{ orderId: string; orderNo: string; label: string; workerName: string }>(`
    const released = await facts.releasedOrder([await facts.newWorker()], '${WORK_DAY}');
    await facts.register(released.jobs[0].id, 'BACKFILL', '${WORK_DAY}');
    const job = released.jobs[0];
    return { orderId: released.orderId, orderNo: (await db.order.findUniqueOrThrow({ where: { id: released.orderId } })).orderNo, label: job.label, workerName: job.workerName };
  `);
  await login(page, { from: `/orders?queue=all&orderNo=${order.orderNo}`, username: E2E_USERS.owner!.username, password: E2E_PASSWORD });
  const row = page.getByRole('list', { name: '管理端工单列表', exact: true }).locator(':scope > li');
  await expect(row).toHaveCount(1);
  await expect(row).toHaveAttribute('data-order-id', order.orderId);

  const sheets = await exportFiltered(page, 1);
  const saved = await withDb((db) => db.query<{ completedQty: string; completedAt: Date }>(
    'SELECT "completedQty"::text, "completedAt" FROM "ProductionJob" WHERE "orderId" = $1 AND status = \'COMPLETED\'', [order.orderId]));
  expect(saved.rows).toHaveLength(1);
  expect(sheets['生产任务']).toHaveLength(1);
  expect(sheets['生产任务']![0]).toMatchObject({
    工单号: order.orderNo, 款式序号: '1', 工艺: order.label, 师傅: order.workerName, 任务状态: '已完工',
    完成数量: String(Number(saved.rows[0]!.completedQty)), 任务来源: '单人派工',
  });
  expect(sheets['生产任务']![0]!['完成时间']).toMatch(/^\d{4}\/\d{2}\/\d{2} \d{2}:\d{2}$/);
});

test('已入销售月账的工单导出时列出月账期间、状态和入账金额', async ({ page }) => {
  test.setTimeout(150_000);
  const order = prepareAssignedProduction<{ orderId: string; orderNo: string; settledFee: string }>(`
    const { confirmAgentMonthlyBill } = require('./lib/agent-monthly-billing/commands.ts');
    const settledAt = new Date('2003-06-12T04:00:00.000Z');
    const order = await db.order.create({ data: {
      orderNo: facts.sales.id + '-bill', customName: '月账关联', submitterId: facts.sales.id, createdById: facts.admin.id, submitterRole: 'SALES',
      settlementType: 'EXTERNAL_SALES', billingMode: 'CHARGE', status: 'SETTLED', priceRevision: 1, pricingStatus: 'ADMIN_CONFIRMED',
      pricingConfirmedAt: settledAt, pricingConfirmedById: facts.admin.id, processingAmount: '361.00', totalAmount: '361.00', confirmedFee: '361.00',
      settledFee: '361.00', settledAt, settlementContractVersion: 2, shippedAt: settledAt,
    } });
    const bill = await db.agentMonthlyBill.create({ data: { agentUserId: facts.sales.id, period: '2003-06', agentUsernameSnapshot: facts.sales.id, agentDisplayNameSnapshot: '月账页面销售' } });
    await confirmAgentMonthlyBill(bill.id, facts.admin, require('node:crypto').randomUUID());
    return { orderId: order.id, orderNo: order.orderNo, settledFee: '361.00' };
  `);
  await login(page, { from: `/orders?queue=all&orderNo=${order.orderNo}`, username: E2E_USERS.owner!.username, password: E2E_PASSWORD });
  const row = page.getByRole('list', { name: '管理端工单列表', exact: true }).locator(':scope > li');
  await expect(row).toHaveCount(1);
  await expect(row).toHaveAttribute('data-order-id', order.orderId);

  const sheets = await exportFiltered(page, 1);
  expect(sheets['账单关联']).toHaveLength(1);
  expect(sheets['账单关联']![0]).toMatchObject({ 工单号: order.orderNo, 账单来源: '销售月账', 账单期间: '2003-06', 账单销售: '月账页面销售', 账单状态: '已确认·待收', 本工单入账金额: order.settledFee });
  const saved = await withDb((db) => db.query<{ settledFeeSnapshot: string }>(
    'SELECT "settledFeeSnapshot"::text FROM "AgentMonthlyBillItem" WHERE "orderId" = $1', [order.orderId]));
  expect(saved.rows).toEqual([{ settledFeeSnapshot: order.settledFee }]);
});

test('待核价工单导出时总额与待核款式的价格留空，与列表一样不计入合计', async ({ page }) => {
  test.setTimeout(150_000);
  const order = prepareAssignedProduction<{ orderId: string; orderNo: string; known: string }>(`
    const { createExternalDraft, submitWithLatestQuote } = require('./lib/order/__tests__/fixtures/external-order.ts');
    const orderId = await createExternalDraft(facts.sales, { quantity: 1000, unitsPerBag: 1, mixedSecondStyle: true, customSizeSecondStyle: true, isSfCollect: true });
    const { offered } = await submitWithLatestQuote(orderId, facts.sales);
    return { orderId, orderNo: (await db.order.findUniqueOrThrow({ where: { id: orderId } })).orderNo, known: offered.total };
  `);
  await login(page, { from: `/orders?queue=all&orderNo=${order.orderNo}`, username: E2E_USERS.owner!.username, password: E2E_PASSWORD });
  const row = page.getByRole('list', { name: '管理端工单列表', exact: true }).locator(':scope > li');
  await expect(row).toHaveCount(1);
  await expect(row).toHaveAttribute('data-order-id', order.orderId);
  await expect(row).toContainText('未计入合计');

  const sheets = await exportFiltered(page, 1);
  expect(sheets['工单']![0]).toMatchObject({ 工单号: order.orderNo, 工单总额: null, 当前金额: null, 金额依据: null, 已知金额: order.known, 核价状态: '待核价' });
  expect(sheets['款式']!.map((item) => item['核价状态'])).toEqual(['已定价', '待核价']);
  expect(sheets['款式']![1]).toMatchObject({ 成交单价: null, 一次性费用: null, 成交小计: null });
  const saved = await withDb((db) => db.query<{ quotedFeeCompleteness: string; quoteDisposition: string }>(
    `SELECT o."quotedFeeCompleteness"::text, i."quoteDisposition"::text FROM "Order" o JOIN "OrderItem" i ON i."orderId" = o.id
      WHERE o.id = $1 AND i.sequence = 2`, [order.orderId]));
  expect(saved.rows[0]).toEqual({ quotedFeeCompleteness: 'EXCLUDES_MANUAL_ITEMS', quoteDisposition: 'MANUAL_PRICING_REQUIRED' });
});

test('取消工单按结算金额筛选后导出，文件保留原总额并列出当前金额和取消结算金额', async ({ page }) => {
  test.setTimeout(150_000);
  const order = prepareAssignedProduction<{ orderId: string; orderNo: string; totalAmount: string }>(`
    const { createExternalDraft, submitWithLatestQuote } = require('./lib/order/__tests__/fixtures/external-order.ts');
    const { createOrderChangeRequest, previewOrderCancellationSettlement, reviewOrderChangeRequest } = require('./lib/order/change-request.ts');
    const orderId = await createExternalDraft(facts.sales, { quantity: 1000, unitsPerBag: 1 });
    await submitWithLatestQuote(orderId, facts.sales);
    const submitted = await db.order.findUniqueOrThrow({ where: { id: orderId } });
    const request = await createOrderChangeRequest({ orderId, expectedRevision: submitted.revision, expectedWorkOrderVersion: submitted.workOrderVersion,
      type: 'CANCEL', reason: '客户不再需要', items: [] }, facts.sales);
    const preview = await previewOrderCancellationSettlement({ requestId: request.id, producedQty: 0 }, facts.admin);
    await reviewOrderChangeRequest({ requestId: request.id, decision: 'APPROVE', reviewRemark: null, producedQty: 0, pendingChargeResolutions: [],
      expectedPriceRevision: preview.priceRevision, expectedQuoteToken: preview.quoteToken, expectedProductionFactsToken: preview.productionFactsToken,
      settleFee: '13.00', settleFeeAdjustmentReason: '与客户核定' }, facts.admin);
    const cancelled = await db.order.findUniqueOrThrow({ where: { id: orderId } });
    return { orderId, orderNo: cancelled.orderNo, totalAmount: cancelled.totalAmount.toFixed(2) };
  `);
  expect(Number(order.totalAmount)).toBeGreaterThan(14);
  // 金额上限低于原总额、高于结算金额。
  await login(page, { from: `/orders?queue=all&orderNo=${order.orderNo}&status=CANCELLED&amountMax=14`, username: E2E_USERS.owner!.username, password: E2E_PASSWORD });
  const row = page.getByRole('list', { name: '管理端工单列表', exact: true }).locator(':scope > li');
  await expect(row).toHaveCount(1);
  await expect(row).toHaveAttribute('data-order-id', order.orderId);
  await expect(page.locator('span').filter({ hasText: /^金额合计/ })).toContainText('13.00');

  const sheets = await exportFiltered(page, 1);
  expect(sheets['工单']![0]).toMatchObject({ 工单号: order.orderNo, 工单总额: order.totalAmount, 当前金额: '13.00', 金额依据: '结算金额' });
  expect(sheets['修改申请']).toHaveLength(1);
  expect(sheets['修改申请']![0]).toMatchObject({ 工单号: order.orderNo, 申请类型: '取消申请', 申请状态: '已同意', 已生产数量: '0', 取消结算金额: '13.00' });
  const saved = await withDb((db) => db.query<{ settledFee: string; settleFee: string }>(
    `SELECT o."settledFee"::text, r."settleFee"::text FROM "Order" o JOIN "OrderChangeRequest" r ON r."orderId" = o.id WHERE o.id = $1`, [order.orderId]));
  expect(saved.rows).toEqual([{ settledFee: '13.00', settleFee: '13.00' }]);
});

test('待打印的筛选结果导出后只含尚未打印的工单', async ({ page }) => {
  test.setTimeout(150_000);
  const orders = prepareAssignedProduction<{ salesId: string; waitingNo: string; printedId: string }>(`
    const { recordRenderedPrintInTx } = require('./lib/order/print-jobs.ts');
    const [waiting, printed] = [await facts.releasedOrder([await facts.newWorker()], '${WORK_DAY}'), await facts.releasedOrder([await facts.newWorker()], '${WORK_DAY}')];
    const order = await db.order.findUniqueOrThrow({ where: { id: printed.orderId } });
    await db.$transaction((tx) => recordRenderedPrintInTx(tx, { orderId: order.id, workOrderVersion: order.workOrderVersion, attemptKey: 'e2e-print:' + order.id }, facts.admin, async () => true));
    return { salesId: facts.sales.id, waitingNo: (await db.order.findUniqueOrThrow({ where: { id: waiting.orderId } })).orderNo, printedId: printed.orderId };
  `);
  await login(page, { from: `/orders?queue=print&submitterId=${orders.salesId}`, username: E2E_USERS.owner!.username, password: E2E_PASSWORD });
  await expect(page.getByRole('list', { name: '管理端工单列表', exact: true }).locator(':scope > li')).toHaveCount(1);
  const sheets = await exportFiltered(page, 1);
  expect(sheets['工单']!.map((row) => row['工单号'])).toEqual([orders.waitingNo]);
  expect(sheets['操作记录']!.map((row) => row['操作'])).not.toContain('已打印');
  const printed = await withDb((db) => db.query('SELECT 1 FROM "OrderPrintJob" WHERE "orderId" = $1 AND state = \'PRINTED\'', [orders.printedId]));
  expect(printed.rowCount).toBe(1);
});

test('勾选工单导出后执行定期清理，最近导出仍显示所选工单并可下载', async ({ page }) => {
  test.setTimeout(150_000);
  const order = prepareAssignedProduction<{ orderId: string; orderNo: string }>(`
    const order = await facts.confirmedOrder([['亚金'], ['红金']]);
    return { orderId: order.id, orderNo: order.orderNo };
  `);
  await login(page, { from: `/orders?queue=all&orderNo=${order.orderNo}`, username: E2E_USERS.owner!.username, password: E2E_PASSWORD });
  await page.getByRole('checkbox', { name: new RegExp(`^选择工单 .*${order.orderNo}`) }).check();
  await page.getByRole('button', { name: '导出所选', exact: true }).click();
  const savedScope = () => withDb(async (db) => (await db.query<{ id: string; status: string; filters: unknown }>(
    `SELECT e.id, e.status::text, e.filters FROM "OrderExport" e JOIN "OrderExportSelection" s ON s."exportId" = e.id WHERE s."orderId" = $1`, [order.orderId])).rows);
  await expect.poll(async () => (await savedScope()).map((row) => row.status), { timeout: 30_000 }).toEqual(['READY']);
  prepareAssignedProduction(`
    const { runOrderExportCleanupTask } = require('./lib/cron/tasks.ts');
    for (let round = 0; round < 2; round += 1) await runOrderExportCleanupTask('${WORK_DAY}');
    return null;
  `);
  expect((await savedScope()).map((row) => row.filters)).toEqual([{ scope: 'selected' }]);

  await page.reload();
  await page.getByRole('button', { name: '导出工单', exact: true }).click();
  const newest = page.getByRole('dialog', { name: '导出工单', exact: true }).getByRole('list', { name: '最近导出记录' }).getByRole('listitem').first();
  await expect(newest).toContainText('所选工单');
  await expect(newest).toContainText('1 张工单');
  const downloaded = page.waitForEvent('download');
  await newest.getByRole('button', { name: '下载', exact: true }).click();
  const sheets = await readWorkbookSheets(await readFile(await (await downloaded).path()));
  expect(sheets['工单']!.map((row) => row['工单号'])).toEqual([order.orderNo]);
});

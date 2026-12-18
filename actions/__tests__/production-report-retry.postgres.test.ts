import { createHash, randomUUID } from 'node:crypto';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { db } from '@/lib/db';
import { defaultReportBatch } from '@/lib/production/report-batch';
import { resolveReporterPieceworkRate } from '@/lib/salary/piecework-rate-selection';
import { todayShanghai } from '@/lib/dashboard/shanghai-clock';

const auth = vi.hoisted(() => ({ actor: { id: '', role: 'WORKER' } }));
vi.mock('server-only', () => ({}));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('@/lib/notification/dispatch', () => ({ dispatchNotification: vi.fn() }));
vi.mock('@/lib/auth/permissions', () => ({ requirePermission: vi.fn(async () => auth.actor) }));
import { reportProductionOperationAction, reportProductionProgressAction } from '../production-operations';

const url = process.env.DATABASE_URL;
const isolated = !!url && url === process.env.E2E_DATABASE_URL && new URL(url).pathname.slice(1) === process.env.E2E_DATABASE_CONFIRM_DATABASE && /_e2e_/.test(new URL(url).pathname);
const pg = isolated ? describe : describe.skip;
const prefix = `retry_${randomUUID().replaceAll('-', '')}`;
const adminId = `${prefix}_admin`;

async function newWorker(workerType: 'PACKER' | 'MACHINE') {
  const id = `worker_${randomUUID()}`;
  await db.user.create({ data: { id, username: id, password: 'not-a-login-hash', displayName: '报工师傅', role: 'WORKER', workerType, ...(workerType === 'MACHINE' ? { machineType: 'HAND_PRESS' as const } : {}) } });
  return id;
}

async function newOrder() {
  return db.order.create({ data: { orderNo: `RETRY-${randomUUID()}`, customName: '跨日重试验收', submitterId: adminId, createdById: adminId, submitterRole: 'SALES', settlementType: 'EXTERNAL_SALES',
    pricingStatus: 'ADMIN_CONFIRMED', pricingConfirmedAt: new Date(), pricingConfirmedById: adminId, confirmedFee: '100', totalAmount: '100', status: 'PACKING', scheduledAt: new Date(),
    items: { create: { name: '验收款', sequence: 1, quantity: 20, pricingRoute: 'CUSTOM_SINGLE_FLAT_FOIL', productStructure: 'STANDARD_ENVELOPE', foilTechnique: 'FLAT' } } }, include: { items: true } });
}

/** 计划 20 袋的包装工序。 */
async function packingOperation() {
  const order = await newOrder();
  const group = await db.orderPackagingGroup.create({ data: { orderId: order.id, sequence: 1, mode: 'SINGLE_STYLE', actualBagCount: 20, lines: { create: { orderItemId: order.items[0].id, unitsPerBag: 1 } } } });
  return db.productionOperation.create({ data: { orderId: order.id, operationType: 'PACKING', unit: 'PER_BAG', plannedQty: 20,
    sources: { create: { sourceType: 'PACKAGING_GROUP', packagingGroupId: group.id, sourceQty: 20 } } } });
}

async function progressStep() {
  const order = await newOrder();
  const code = `RETRY_${randomUUID()}`;
  const craft = await db.craft.create({ data: { name: code, code, defaultWorkerType: 'MACHINE', defaultMachineType: 'HAND_PRESS' } });
  return db.productionProgressStep.create({ data: { orderId: order.id, orderItemId: order.items[0].id, craftId: craft.id, craftCode: code, craftName: '覆膜', plannedQty: 20 } });
}

async function submitPacking(operationId: string, key: string) {
  const rate = await db.$transaction(tx => resolveReporterPieceworkRate(tx, auth.actor.id, 'PACKING', 'PER_BAG', new Date()));
  const form = new FormData();
  for (const [name, value] of Object.entries({ expectedRateKey: rate.key, expectedPayrollRevision: '0', completedQty: '3', defectQty: '0', reworkQty: '0', workOrderProgressQuantity: '3', idempotencyKey: key })) form.set(name, value);
  return reportProductionOperationAction(operationId, null, form);
}

async function submitProgress(stepId: string, key: string) {
  const form = new FormData();
  for (const [name, value] of Object.entries({ completedQty: '3', defectQty: '0', reworkQty: '0', idempotencyKey: key })) form.set(name, value);
  return reportProductionProgressAction(stepId, null, form);
}

async function packingTotals(operationId: string) {
  const rows = await db.productionReport.findMany({ where: { operationId } });
  return { count: rows.length, bags: rows.reduce((sum, row) => sum + Number(row.reportedCompletedQty), 0), cents: rows.reduce((sum, row) => sum + Number(row.amount.mul(100)), 0) };
}

const atShanghai = (value: string) => vi.setSystemTime(new Date(`${value}+08:00`));
const nextDay = () => vi.setSystemTime(Date.now() + 86400000);

/** 旧版本写入的标识：事实中含请求当天的上海日期。 */
function datedKey(kind: 'operation' | 'progress', targetId: string, date: string) {
  return `report:${createHash('sha256').update(JSON.stringify([kind, targetId, auth.actor.id, 3, 0, 0, kind === 'operation' ? 3 : null, date, 0])).digest('hex')}`;
}

pg.sequential('同一报工批次跨上海午夜重试 · real PostgreSQL', { timeout: 30_000 }, () => {
  beforeAll(async () => {
    await db.user.create({ data: { id: adminId, username: adminId, password: 'not-a-login-hash', displayName: '管理员', role: 'ADMIN' } });
  });
  afterEach(() => { vi.useRealTimers(); });

  it('计件报工跨日重试只记一次产量和提成，新批次照常入账', async () => {
    auth.actor = { id: await newWorker('PACKER'), role: 'WORKER' };
    const operation = await packingOperation();
    vi.useFakeTimers({ toFake: ['Date'] });
    const today = todayShanghai();
    atShanghai(`${today}T23:59:58`);
    expect(await submitPacking(operation.id, 'batch:0')).toMatchObject({ status: 'success', idempotentReplay: false });
    const once = await packingTotals(operation.id);
    expect(once).toMatchObject({ count: 1, bags: 3 });
    expect(once.cents).toBeGreaterThan(0);

    atShanghai(`${today}T23:59:59`);
    expect(await submitPacking(operation.id, 'batch:0')).toMatchObject({ status: 'success', idempotentReplay: true });
    vi.setSystemTime(Date.now() + 2000);
    expect(todayShanghai()).not.toBe(today);
    expect(await submitPacking(operation.id, 'batch:0')).toMatchObject({ status: 'success', idempotentReplay: true });
    expect(await packingTotals(operation.id)).toEqual(once);

    const batch = await defaultReportBatch('operation', operation.id, auth.actor.id);
    expect(batch).toBe(1);
    expect(await submitPacking(operation.id, `batch:${batch}`)).toMatchObject({ status: 'success', idempotentReplay: false });
    expect(await packingTotals(operation.id)).toEqual({ count: 2, bags: 6, cents: once.cents * 2 });
  });

  it('不计薪进度跨日重试只记一次', async () => {
    auth.actor = { id: await newWorker('MACHINE'), role: 'WORKER' };
    const step = await progressStep();
    vi.useFakeTimers({ toFake: ['Date'] });
    expect(await submitProgress(step.id, 'batch:0')).toMatchObject({ status: 'success', idempotentReplay: false });
    nextDay();
    expect(await submitProgress(step.id, 'batch:0')).toMatchObject({ status: 'success', idempotentReplay: true });
    expect(await db.productionProgressReport.count({ where: { progressStepId: step.id } })).toBe(1);
  });

  it.each([
    ['当天提交', 0],
    ['等到次日才写入', 86400000],
  ])('升级前%s的报工，升级后跨日重试仍识别为同一批', async (_label, waited) => {
    const date = todayShanghai(new Date(Date.now() - waited));
    auth.actor = { id: await newWorker('PACKER'), role: 'WORKER' };
    const operation = await packingOperation();
    expect(await submitPacking(operation.id, datedKey('operation', operation.id, date))).toMatchObject({ status: 'success', idempotentReplay: false });
    const once = await packingTotals(operation.id);
    vi.useFakeTimers({ toFake: ['Date'] });
    nextDay();
    expect(await submitPacking(operation.id, 'batch:0')).toMatchObject({ status: 'success', idempotentReplay: true });
    expect(await packingTotals(operation.id)).toEqual(once);
    expect(await submitPacking(operation.id, 'batch:1')).toMatchObject({ status: 'success', idempotentReplay: false });
    vi.useRealTimers();

    auth.actor = { id: await newWorker('MACHINE'), role: 'WORKER' };
    const step = await progressStep();
    expect(await submitProgress(step.id, datedKey('progress', step.id, date))).toMatchObject({ status: 'success', idempotentReplay: false });
    vi.useFakeTimers({ toFake: ['Date'] });
    nextDay();
    expect(await submitProgress(step.id, 'batch:0')).toMatchObject({ status: 'success', idempotentReplay: true });
    expect(await db.productionProgressReport.count({ where: { progressStepId: step.id } })).toBe(1);
  });
});

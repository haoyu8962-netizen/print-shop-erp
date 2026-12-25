import Decimal from 'decimal.js';
import { repairLegacyProductionFacts } from '@/lib/order/legacy-production-facts';
import { getAnalyticsReport } from '@/lib/analytics/service';
import { parseAnalyticsFilters } from '@/lib/analytics/filters';
import { saveOrderManualCharge } from '@/lib/order/commercial-details';
import { preserveCarriedCompletionInTx, reconcileProductionOrderInTx } from '../order-state';
import { createReworkOrder } from '@/lib/order/rework';
import { cancelReworkOrder, getReworkCancellationPreview } from '@/lib/order/rework-cancel';
import { repairProductionMetadata, scanProductionRecovery } from '../recovery';
import { holdFactoryOrder, resumeFactoryOrder } from '@/lib/order/admin-workflow';
import { createOrderChangeRequest, withdrawOrderChangeRequest, previewOrderChangeRequestPricing, reviewOrderChangeRequest, previewOrderCancellationSettlement } from '@/lib/order/change-request';
import { reviewProductionFact } from '../fact-review';
import { dispatchNotification } from '@/lib/notification/dispatch';
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { Client } from 'pg';
import { utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { db } from '@/lib/db';
import { publishProductionDispatch } from '../dispatch';
import { currentDispatchTargets } from '../dispatch-targets';
import { registerProductionCompletion } from '../completion-registration';
import { allocateProductionWages } from '@/lib/salary/production-wages';
import { getPieceworkSettlementDay, getPieceworkSettlementDetail, lockPieceworkSettlement } from '@/lib/salary/piecework-settlement';
import { recordAttendance } from '@/lib/attendance';
import { listWorkerTaskPage } from '../worker-task-page';
import { activateProductionOperationsInTx } from '../operation-materialization-service';
import { newPrintPageAttempt, recordPrintPage } from '@/lib/order/print-record';
import { getOrderForPrint } from '@/lib/order/print-view';
import { getSetting } from '@/lib/settings';
import { createNextOrderPrintRequest } from '@/lib/order/print-jobs';
import { recordBatchPrint } from '@/lib/order/batch-print';
import { orderPdfSnapshotKey } from '@/lib/pdf/order-snapshot';
import { writePdfArtifact } from '@/lib/pdf/artifacts';
import { BACKGROUND_JOB_TYPES } from '@/lib/background-jobs/types';
import { registerShipment } from '@/lib/order/shipment-registration';
import { assertShipOrderReadinessInTx, shipOrder, updateOrderFields } from '@/lib/order';
import { reportProductionOperation } from '../operation-reporting';
import { resolveWorkerWorkOrderScan } from '../work-order-scan';
import { correctProductionRegistration } from '../correct-registration';
import { listProductionWageObligations } from '../wage-obligations';
import { closeProductionWageSupplement } from '../wage-supplement';
import { todayShanghai } from '@/lib/dashboard/shanghai-clock';
import { prepareOrderForProductionInTx } from '@/lib/order/production-readiness';
import { createOutsourceOrder } from '@/lib/outsource';
import { repairLegacyProductionEntry } from '../legacy-entry';
import { finalizeSampleOrderInTx, SampleQuoteChangedError } from '@/lib/order/sample-order';
import * as permissions from '@/lib/auth/permissions';
import { registerProductionCompletionAction } from '@/actions/production-dispatch';

vi.mock('server-only', () => ({}));
vi.mock('@/lib/auth/config', () => ({ auth: vi.fn() }));
vi.mock('@/lib/notification/dispatch', () => ({ dispatchNotification: vi.fn() }));
const url = process.env.DATABASE_URL;
const isolated = !!url && url === process.env.E2E_DATABASE_URL && new URL(url).pathname.slice(1) === process.env.E2E_DATABASE_CONFIRM_DATABASE && /_e2e_/.test(new URL(url).pathname);
const pg = isolated ? describe : describe.skip;
const prefix = `dispatch_${randomUUID().replaceAll('-', '')}`;
const admin = { id: `${prefix}_admin`, role: 'ADMIN' as const, displayName: '排单管理员', username: `${prefix}_admin` };
let worker: { id: string; role: 'WORKER' };
let collaborator: { id: string; role: 'WORKER' };
async function newWorker() {
  const id = `worker_${randomUUID()}`;
  await db.user.create({ data: { id, username: id, password: 'not-a-login-hash', displayName: '生产师傅', role: 'WORKER', workerType: 'MACHINE', machineType: 'HAND_PRESS' } });
  return { id, role: 'WORKER' as const };
}
async function historicalRate(workerId: string, effectiveFrom: Date) {
  // A private, new fixture book: no published/shared book is ever backdated.
  await db.$transaction(async tx => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('print-shop-erp:piecework-price-book:publish'))`;
    const template = await tx.pieceworkPriceBook.findFirstOrThrow({ where: { workerId: null, status: 'PUBLISHED' }, include: { rules: true } });
    const latest = await tx.pieceworkPriceBook.aggregate({ _max: { version: true } });
    const book = await tx.pieceworkPriceBook.create({ data: { workerId, version: latest._max.version! + 1, sourceName: 'TEST historical worker rate',
      rules: { create: template.rules.filter(rule => rule.operationType === 'PARTIAL').map(rule => ({ operationType: rule.operationType, unit: rule.unit, amount: rule.amount, smallOrderAmount: rule.smallOrderAmount, setupAmount: rule.setupAmount })) } } });
    await tx.pieceworkPriceBook.update({ where: { id: book.id }, data: { status: 'PUBLISHED', effectiveFrom, publishedAt: effectiveFrom, publishedById: admin.id,
      sourceSha256: template.sourceSha256, manifestSha256: template.manifestSha256, ruleSetSha256: template.ruleSetSha256, publishNote: '仅隔离测试：原日已生效的独立个人工价' } });
  });
}
async function fixture(quantity = 1000, itemCount = 1) {
  const craft = await db.craft.findUniqueOrThrow({ where: { code: 'FLAT_FOIL_PARTIAL' } });
  const order = await db.order.create({ data: { orderNo: `DISPATCH-${randomUUID()}`, customName: '排单验收工单', submitterId: `${prefix}_sales`, createdById: admin.id, submitterRole: 'SALES', settlementType: 'EXTERNAL_SALES',
    status: 'CONFIRMED', pricingStatus: 'ADMIN_CONFIRMED', pricingConfirmedAt: new Date(), pricingConfirmedById: admin.id, confirmedFee: '100', totalAmount: '100',
    items: { create: Array.from({ length: itemCount }, (_, index) => ({ name: index === 0 ? '验收款' : `验收款 ${index + 1}`, sequence: index + 1, quantity, craft: 'PARTIAL' as const, pricingRoute: 'CUSTOM_SINGLE_FLAT_FOIL' as const, productStructure: 'STANDARD_ENVELOPE' as const, foilTechnique: 'FLAT' as const, frontFoilColors: index === 0 ? ['亚金'] : ['亚金', '红金'], crafts: [craft.id], paperType: '珠光纸' })) } }, include: { items: { orderBy: { sequence: 'asc' } } } });
  for (const [index, item] of order.items.entries()) {
    await db.orderPackagingGroup.create({ data: { orderId: order.id, sequence: index + 1, mode: 'SINGLE_STYLE', actualBagCount: quantity, lines: { create: { orderItemId: item.id, unitsPerBag: 1 } } } });
  }
  const { targets } = await currentDispatchTargets(db, order.id);
  const request = { requestKey: randomUUID(), orders: [{ id: order.id, revision: order.revision, version: order.workOrderVersion, assignments: Object.fromEntries(targets.map(target => [target.key, worker.id])) }] };
  return { order, request };
}
async function assigned() {
  const f = await fixture();
  await publishProductionDispatch(f.request, admin);
  const job = await db.productionJob.findFirstOrThrow({ where: { orderId: f.order.id } });
  return { ...f, job };
}
async function latestHoldId(orderId: string) {
  return (await db.orderWorkflowDecision.findFirstOrThrow({ where: { orderId, action: 'HOLD' }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }] })).id;
}
function completion(job: { id: string; revision: number }, quantity = '1000') { return { jobId: job.id, revision: job.revision, quantity, mode: 'COMPLETE' as const, reason: '' }; }
pg.sequential('single owner dispatch/completion · real PostgreSQL', () => {
  beforeAll(async () => {
    if (!isolated) throw new Error('Disposable database required');
    await db.user.create({ data: { ...admin, password: 'not-a-login-hash' } });
    await db.user.create({ data: { id: `${prefix}_sales`, username: `${prefix}_sales`, displayName: '验收销售', role: 'SALES', password: 'not-a-login-hash' } });
    worker = await newWorker(); collaborator = await newWorker();
    expect(await db.pieceworkPriceBook.count({ where: { status: 'PUBLISHED', workerId: null } })).toBeGreaterThan(0);
  });
  it.each(['FULL_COLORS', 'PARTIAL_MULTIPLIER', 'MISSING_BASIS', 'INVALID_RATE'] as const)('通过 action 返回历史计薪资料 %s 的提示且不写入工资', async scenario => {
    const owner = await newWorker();
    const prepared = await fixture();
    if (scenario === 'FULL_COLORS') {
      await db.user.update({ where: { id: owner.id }, data: { machineType: 'WINDMILL' } });
      const craft = await db.craft.findUniqueOrThrow({ where: { code: 'FLAT_FOIL_SINGLE' } });
      await db.orderItem.update({ where: { id: prepared.order.items[0].id }, data: { craft: 'FULL', crafts: [craft.id] } });
      const { targets } = await currentDispatchTargets(db, prepared.order.id);
      prepared.request.orders[0].assignments = Object.fromEntries(targets.map(target => [target.key, owner.id]));
    }
    prepared.request.orders[0].assignments = Object.fromEntries(Object.keys(prepared.request.orders[0].assignments).map(key => [key, owner.id]));
    await publishProductionDispatch(prepared.request, admin);
    const f = { ...prepared, job: await db.productionJob.findFirstOrThrow({ where: { orderId: prepared.order.id } }) };
    const snapshot = f.job.snapshot as Record<string, import('@/generated/prisma/client').Prisma.JsonValue>;
    await db.productionJob.update({ where: { id: f.job.id }, data: {
      snapshot: scenario === 'FULL_COLORS'
        ? { ...snapshot, items: [{ id: f.order.items[0].id, quantity: 1000, frontFoilColors: [], backFoilColors: [] }] }
        : { ...snapshot, registrationPricing: scenario === 'MISSING_BASIS' ? { mode: 'AUTOMATIC' }
          : { mode: 'AUTOMATIC', priceBookId: 'historical-fixture', priceBookVersion: 1, ruleSetSha256: 'a'.repeat(64), source: 'UNIFIED', policyBookId: null, policyBookVersion: null, useUnifiedRates: true,
            rate: scenario === 'INVALID_RATE' ? 'not-money' : '0.0070', smallOrderAmount: '12', setupAmount: '5', multiplier: 1.5 } },
    } });
    if (scenario === 'FULL_COLORS') {
      await db.$transaction(async tx => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('print-shop-erp:piecework-price-book:publish'))`;
        const latest = await tx.pieceworkPriceBook.aggregate({ _max: { version: true } });
        const book = await tx.pieceworkPriceBook.create({ data: { workerId: owner.id, useUnifiedRates: false, version: latest._max.version! + 1, sourceName: '历史专版缺颜色隔离夹具',
          rules: { create: { operationType: 'FULL', unit: 'PER_PIECE', amount: '0.01', smallOrderAmount: '20', setupAmount: '10' } },
        } });
        await tx.pieceworkPriceBook.update({ where: { id: book.id }, data: { status: 'PUBLISHED', effectiveFrom: new Date(Date.now() - 1000), publishedAt: new Date(), publishedById: admin.id, sourceSha256: 'a'.repeat(64), manifestSha256: 'b'.repeat(64), ruleSetSha256: 'c'.repeat(64), publishNote: '只用于独立测试师傅的历史资料回归' } });
      });
    }
    const permission = vi.spyOn(permissions, 'requirePermission').mockResolvedValue(await db.user.findUniqueOrThrow({ where: { id: owner.id } }));
    try {
      const form = new FormData();
      Object.entries(completion(f.job)).forEach(([key, value]) => form.set(key, String(value)));
      const message = scenario === 'FULL_COLORS' ? '专版须有 1–3 个颜色，请核对款式颜色'
        : scenario === 'PARTIAL_MULTIPLIER' ? '计薪数量与次数须为正整数，次数最多 999' : '原计薪资料不完整，请先核对历史记录';
      await expect(registerProductionCompletionAction(null, form)).resolves.toEqual({ ok: false, message });
      expect(permission).toHaveBeenCalledWith('task:report');
      expect(await db.productionWage.count({ where: { jobId: f.job.id } })).toBe(0);
      expect(await db.productionJob.findUniqueOrThrow({ where: { id: f.job.id } })).toMatchObject({ status: 'PENDING', revision: f.job.revision });
    } finally {
      permission.mockRestore();
    }
  });
  async function readyPending() {
    const f = await fixture();
    await db.order.update({ where: { id: f.order.id }, data: { status: 'PENDING_FACTORY', receiverAddress: '广东省广州市测试路', receiverPhone: '13800000000', processingAmount: '100', packagingAmount: '0' } });
    await db.orderItem.updateMany({ where: { orderId: f.order.id }, data: { subtotal: '100' } });
    await db.orderPackagingGroup.updateMany({ where: { orderId: f.order.id }, data: { subtotal: '0' } });
    return f;
  }
  it('按款式名称可查到旧包装组的工序，计数和分页一致', async () => {
    const f = await fixture();
    const packer = await newWorker();
    await db.user.update({ where: { id: packer.id }, data: { workerType: 'PACKER', machineType: null } });
    const name = `查款_%${randomUUID()}`;
    await db.orderItem.update({ where: { id: f.order.items[0].id }, data: { name } });
    await db.order.update({ where: { id: f.order.id }, data: { status: 'RELEASED' } });
    const group = await db.orderPackagingGroup.findFirstOrThrow({ where: { orderId: f.order.id } });
    const op = await db.productionOperation.create({ data: { orderId: f.order.id, workOrderVersion: f.order.workOrderVersion,
      operationType: 'PACKING', unit: 'PER_BAG', plannedQty: 1000,
      sources: { create: { sourceType: 'PACKAGING_GROUP', packagingGroupId: group.id, sourceQty: 1000 } } } });
    const result = await listWorkerTaskPage(packer, { view: 'paid', q: name });
    expect(result.total).toBe(1);
    expect(result.operations.map(row => row.id)).toEqual([op.id]);
  });
  it('prepares pending packing when sales fills the missing shipping address', async () => {
    const f = await readyPending();
    await db.orderItem.updateMany({ where: { orderId: f.order.id }, data: { craft: 'PRINT', crafts: [], hasLocalFoil: false, frontFoilColors: [], backFoilColors: [] } });
    const before = await db.order.update({ where: { id: f.order.id }, data: { receiverName: '测试收件人', receiverAddress: null, isSfCollect: true } });
    await db.orderShipment.create({ data: { orderId: f.order.id, sequence: 1, receiverName: before.receiverName, receiverPhone: before.receiverPhone } });
    const result = await updateOrderFields(f.order.id, { expectedEditVersion: before.editVersion, receiverAddress: '广东省广州市测试路' }, { id: before.submitterId, role: 'SALES' });
    expect(result.status).toBe('RELEASED');
    const after = await db.order.findUniqueOrThrow({ where: { id: f.order.id } });
    expect(after.status).toBe('RELEASED');
    expect(after.confirmedFee?.toString()).toBe('100');
    expect(await db.productionJob.count({ where: { orderId: f.order.id } })).toBe(0);
    expect(vi.mocked(dispatchNotification).mock.calls.filter(([event, payload]) => event === 'ORDER_SCHEDULED' && 'orderId' in payload && payload.orderId === f.order.id)).toHaveLength(1);
  });
  it.each(['WITHDRAW', 'DENY', 'STALE'] as const)('prepares pending packing after a legacy pending change becomes %s', async mode => {
    const f = await readyPending();
    await db.orderItem.updateMany({ where: { orderId: f.order.id }, data: { craft: 'PRINT', crafts: [], hasLocalFoil: false, frontFoilColors: [], backFoilColors: [] } });
    // Reproduce a historical pending request, before automatic preparation existed.
    const request = await db.orderChangeRequest.create({ data: { orderId: f.order.id, requesterId: f.order.submitterId, baseRevision: mode === 'STALE' ? 0 : f.order.revision, baseWorkOrderVersion: f.order.workOrderVersion, type: 'MODIFY', reason: '旧单资料核对', beforeSnapshot: {}, proposedChanges: {} } });
    if (mode === 'WITHDRAW') await withdrawOrderChangeRequest({ requestId: request.id }, { id: f.order.submitterId, role: 'SALES' });
    else await reviewOrderChangeRequest({ requestId: request.id, decision: mode === 'DENY' ? 'DENY' : 'APPROVE', reviewRemark: '完成核对', pendingChargeResolutions: [] }, admin);
    expect((await db.orderChangeRequest.findUniqueOrThrow({ where: { id: request.id } })).status).toBe(mode === 'WITHDRAW' ? 'WITHDRAWN' : mode === 'DENY' ? 'DENIED' : 'STALE');
    expect((await db.order.findUniqueOrThrow({ where: { id: f.order.id } })).status).toBe('RELEASED');
    expect(await db.productionJob.count({ where: { orderId: f.order.id } })).toBe(0);
    expect(vi.mocked(dispatchNotification).mock.calls.filter(([event, payload]) => event === 'ORDER_SCHEDULED' && 'orderId' in payload && payload.orderId === f.order.id)).toHaveLength(1);
  });
  it('returns a readable commercial conflict and rolls back the charge and pricing revision', async () => {
    const f = await readyPending();
    await db.orderItem.updateMany({ where: { orderId: f.order.id }, data: { craft: 'PRINT', crafts: [], hasLocalFoil: false, frontFoilColors: [] } });
    await db.$transaction(tx => prepareOrderForProductionInTx(tx, f.order.id, admin, new Date()));
    await db.productionOperation.updateMany({ where: { orderId: f.order.id }, data: { plannedQty: '999' } });
    const before = await db.order.update({ where: { id: f.order.id }, data: { status: 'CONFIRMED', totalAmount: '101', confirmedFee: '101' } });
    await expect(saveOrderManualCharge({ orderId: f.order.id, expectedPriceRevision: before.priceRevision, chargeId: null, categoryCode: 'APPROVED_ADJUSTMENT', amount: '1', description: '隔离测试附加费', approvalReference: '隔离测试审批', reason: '补齐收费明细' }, admin)).rejects.toMatchObject({ name: 'OrderCommercialDetailsError', message: expect.stringContaining('本次收费未保存') });
    expect(await db.orderCustomerCharge.count({ where: { orderId: f.order.id } })).toBe(0);
    const after = await db.order.findUniqueOrThrow({ where: { id: f.order.id } });
    expect(after.priceRevision).toBe(before.priceRevision);
    expect(after.status).toBe('CONFIRMED');
  });
  it('returns a readable facts-repair conflict and preserves the previous facts and revision', async () => {
    const f = await readyPending();
    await db.orderItem.updateMany({ where: { orderId: f.order.id }, data: { craft: 'PRINT', crafts: [], hasLocalFoil: false, frontFoilColors: [] } });
    await db.$transaction(tx => prepareOrderForProductionInTx(tx, f.order.id, admin, new Date()));
    await db.productionOperation.updateMany({ where: { orderId: f.order.id }, data: { plannedQty: '999' } });
    await db.orderItem.updateMany({ where: { orderId: f.order.id }, data: { craft: null } });
    const before = await db.order.update({ where: { id: f.order.id }, data: { status: 'CONFIRMED' } });
    await expect(repairLegacyProductionFacts({ orderId: f.order.id, expectedOrderRevision: before.revision, items: [{ itemId: f.order.items[0].id, craft: 'PRINT' }] }, admin)).rejects.toMatchObject({ name: 'LegacyProductionFactsError', message: expect.stringContaining('本次补录未保存') });
    expect((await db.orderItem.findUniqueOrThrow({ where: { id: f.order.items[0].id } })).craft).toBeNull();
    expect((await db.order.findUniqueOrThrow({ where: { id: f.order.id } })).revision).toBe(before.revision);
  });
  it('does not convert legacy tasks with production history into new owner jobs', async () => {
    const f = await fixture();
    const craft = await db.craft.findUniqueOrThrow({ where: { code: 'FLAT_FOIL_PARTIAL' } });
    const task = await db.productionTask.create({ data: { orderItemId: f.order.items[0].id, craftId: craft.id, workerId: worker.id, plannedQty: 1000, status: 'IN_PROGRESS' } });
    await expect(publishProductionDispatch(f.request, admin)).rejects.toThrow('已有历史报工');
    expect(await db.productionJob.count({ where: { orderId: f.order.id } })).toBe(0);
    expect((await db.order.findUniqueOrThrow({ where: { id: f.order.id } })).simpleProduction).toBe(false);
    expect((await db.productionTask.findUniqueOrThrow({ where: { id: task.id } })).status).toBe('IN_PROGRESS');
  });
  it('assigns a pending order in one transaction and preserves saved prices on replay', async () => {
    const f = await readyPending();
    await publishProductionDispatch(f.request, admin);
    await publishProductionDispatch(f.request, admin);
    const saved = await db.order.findUniqueOrThrow({ where: { id: f.order.id } });
    expect(saved).toMatchObject({ status: 'RELEASED', simpleProduction: true });
    expect(saved.confirmedFee?.toString()).toBe('100');
    expect(await db.orderLog.count({ where: { orderId: saved.id, action: 'ORDER_READY_FOR_PRODUCTION' } })).toBe(1);
    expect(await db.productionJob.count({ where: { orderId: saved.id } })).toBe(1);
    expect(await db.orderPrintJob.count({ where: { orderId: saved.id } })).toBe(1);
  });
  it('rolls back pending preparation for invalid fees without creating jobs or printing', async () => {
    const f = await readyPending();
    await db.order.update({ where: { id: f.order.id }, data: { totalAmount: '999' } });
    await expect(publishProductionDispatch(f.request, admin)).rejects.toThrow('费用明细');
    expect((await db.order.findUniqueOrThrow({ where: { id: f.order.id } })).status).toBe('PENDING_FACTORY');
    expect(await db.productionJob.count({ where: { orderId: f.order.id } })).toBe(0);
    expect(await db.orderPrintJob.count({ where: { orderId: f.order.id } })).toBe(0);
  });
  it('automatically prepares samples for shipping with no production assignment or wage records', async () => {
    const f = await readyPending();
    await db.order.update({ where: { id: f.order.id }, data: { purpose: 'SAMPLE_SHIPMENT' } });
    const prepared = await db.$transaction(tx => prepareOrderForProductionInTx(tx, f.order.id, admin, new Date()));
    expect(prepared).toMatchObject({ ready: true, status: 'PACKING' });
    expect(await db.productionOperation.count({ where: { orderId: f.order.id } })).toBe(0);
    expect(await db.productionJob.count({ where: { orderId: f.order.id } })).toBe(0);
    const current = await db.order.findUniqueOrThrow({ where: { id: f.order.id } });
    await expect(publishProductionDispatch({ ...f.request, orders: [{ ...f.request.orders[0], revision: current.revision }] }, admin)).rejects.toThrow('寄样');
  });
  it('automatically activates packing-only orders without switching their packing wage mode', async () => {
    const f = await readyPending();
    await db.orderItem.updateMany({ where: { orderId: f.order.id }, data: { craft: 'PRINT', crafts: [], hasLocalFoil: false, frontFoilColors: [], backFoilColors: [] } });
    const prepared = await db.$transaction(tx => prepareOrderForProductionInTx(tx, f.order.id, admin, new Date()));
    expect(prepared).toMatchObject({ ready: true, status: 'RELEASED' });
    expect((await db.order.findUniqueOrThrow({ where: { id: f.order.id } })).simpleProduction).toBe(false);
    expect(await db.productionOperation.findMany({ where: { orderId: f.order.id }, select: { operationType: true } })).toEqual([{ operationType: 'PACKING' }]);
    expect(await db.productionJob.count({ where: { orderId: f.order.id } })).toBe(0);
  });
  it('prepares legacy packing automatically after missing production facts are repaired', async () => {
    const f = await readyPending();
    await db.orderPackagingGroup.deleteMany({ where: { orderId: f.order.id } });
    await db.orderItem.updateMany({ where: { orderId: f.order.id }, data: { craft: null, crafts: [], hasLocalFoil: false, frontFoilColors: [], pack: 10 } });
    const result = await repairLegacyProductionFacts({ orderId: f.order.id, expectedOrderRevision: f.order.revision, packagingMode: 'SINGLE_STYLE', items: [{ itemId: f.order.items[0].id, craft: 'PRINT' }] }, admin);
    expect(result).toMatchObject({ ready: true, status: 'RELEASED' });
    const saved = await db.order.findUniqueOrThrow({ where: { id: f.order.id } });
    expect(result.revision).toBe(saved.revision);
    expect(saved.confirmedFee?.toFixed(2)).toBe('100.00');
    expect(await db.productionJob.count({ where: { orderId: f.order.id } })).toBe(0);
  });
  it('prepares legacy packing after a commercial fee correction and returns the final price revision', async () => {
    const f = await readyPending();
    await db.orderItem.updateMany({ where: { orderId: f.order.id }, data: { craft: 'PRINT', crafts: [], hasLocalFoil: false, frontFoilColors: [] } });
    await db.order.update({ where: { id: f.order.id }, data: { totalAmount: '101', confirmedFee: '101' } });
    const result = await saveOrderManualCharge({ orderId: f.order.id, expectedPriceRevision: f.order.priceRevision, chargeId: null, categoryCode: 'APPROVED_ADJUSTMENT', amount: '1', description: '隔离测试附加费', approvalReference: '隔离测试审批', reason: '补齐收费明细' }, admin);
    const saved = await db.order.findUniqueOrThrow({ where: { id: f.order.id } });
    expect(saved.status).toBe('RELEASED');
    expect(result.priceRevision).toBe(saved.priceRevision);
    expect(saved.confirmedFee?.toFixed(2)).toBe('101.00');
  });
  it('advances revision and notification when reusing existing packing operations', async () => {
    const f = await readyPending();
    await db.orderItem.updateMany({ where: { orderId: f.order.id }, data: { craft: 'PRINT', crafts: [], hasLocalFoil: false, frontFoilColors: [] } });
    await db.$transaction(tx => prepareOrderForProductionInTx(tx, f.order.id, admin, new Date()));
    const before = await db.order.update({ where: { id: f.order.id }, data: { status: 'CONFIRMED' } });
    const prepared = await db.$transaction(tx => prepareOrderForProductionInTx(tx, f.order.id, admin, new Date()));
    expect(prepared.scheduledNotification?.payload.orderId).toBe(f.order.id);
    expect((await db.order.findUniqueOrThrow({ where: { id: f.order.id } })).revision).toBe(before.revision + 1);
    expect(await db.productionOperation.count({ where: { orderId: f.order.id } })).toBe(1);
  });
  it('creates an external work order and prepares pending fulfillment without assigning factory workers', async () => {
    const f = await readyPending();
    const craft = await db.craft.create({ data: { code: `OUT_${randomUUID()}`, name: `验收外协${randomUUID()}`, isOutsource: true } });
    await db.orderItem.updateMany({ where: { orderId: f.order.id }, data: { craft: 'PRINT', crafts: [craft.id], hasLocalFoil: false, frontFoilColors: [] } });
    const input = { idempotencyKey: randomUUID(), orderId: f.order.id, orderItemIds: [f.order.items[0].id], itemQuantities: [{ orderItemId: f.order.items[0].id, quantity: f.order.items[0].quantity }], supplierName: '隔离测试供应商', craftDescription: '外协印刷', amount: '50', supplierContact: null, specialRequirement: null, totalQty: null, expectedDate: null, remark: null };
    const created = await createOutsourceOrder(input, admin);
    await expect(createOutsourceOrder(input, admin)).resolves.toEqual(created);
    expect((await db.order.findUniqueOrThrow({ where: { id: f.order.id } })).status).toBe('RELEASED');
    expect(await db.productionJob.count({ where: { orderId: f.order.id } })).toBe(0);
    expect(await db.outsourceOrder.count({ where: { orderId: f.order.id } })).toBe(1);
  });
  it.each([null, '0.00', '26.50'])('无建单审计的旧外协单改价时间倒序且金额重复时，仍只接受原金额 %s', async amount => {
    const { order } = await fixture();
    const input = {
      idempotencyKey: randomUUID(), orderId: order.id, orderItemIds: [order.items[0].id],
      supplierName: '外协旧单测试', supplierContact: null, craftDescription: null, specialRequirement: null,
      totalQty: order.items[0].quantity, expectedDate: null, remark: null, amount,
    };
    const legacy = await db.outsourceOrder.create({ data: { ...input, createdById: admin.id, amount: '48.99' } });
    const change = { outsourceOrderId: legacy.id, changedById: admin.id, reason: '历史对账' };
    await db.outsourceAmountChange.createMany({ data: [
      { ...change, idempotencyKey: randomUUID(), previousAmount: amount, newAmount: '48.99', createdAt: new Date(3000) },
      { ...change, idempotencyKey: randomUUID(), previousAmount: '48.99', newAmount: '81.23', createdAt: new Date(2000) },
      { ...change, idempotencyKey: randomUUID(), previousAmount: '81.23', newAmount: '48.99', createdAt: new Date(1000) },
    ] });
    const request = { ...input, itemQuantities: [{ orderItemId: order.items[0].id, quantity: order.items[0].quantity }] };
    await expect(createOutsourceOrder(request, admin)).resolves.toEqual({ id: legacy.id });
    for (const wrong of ['48.99', '81.23', amount === null ? '0.00' : null]) {
      await expect(createOutsourceOrder({ ...request, amount: wrong }, admin)).rejects.toThrow('请求标识已被其他内容使用');
    }
    expect((await db.outsourceOrder.findUniqueOrThrow({ where: { id: legacy.id } })).amount?.toFixed(2)).toBe('48.99');
    expect(await db.outsourceAmountChange.count({ where: { outsourceOrderId: legacy.id } })).toBe(3);
  });
  it('creates an external work order even when old operations conflict with automatic preparation', async () => {
    const f = await readyPending();
    await db.orderItem.updateMany({ where: { orderId: f.order.id }, data: { craft: 'PRINT', crafts: [], hasLocalFoil: false, frontFoilColors: [] } });
    await db.$transaction(tx => prepareOrderForProductionInTx(tx, f.order.id, admin, new Date()));
    await db.productionOperation.updateMany({ where: { orderId: f.order.id }, data: { plannedQty: '999' } });
    const before = await db.order.update({ where: { id: f.order.id }, data: { status: 'CONFIRMED' } });
    const input = { idempotencyKey: randomUUID(), orderId: f.order.id, orderItemIds: [f.order.items[0].id], itemQuantities: [{ orderItemId: f.order.items[0].id, quantity: f.order.items[0].quantity }], supplierName: '隔离测试供应商', craftDescription: '外协印刷', amount: '50', supplierContact: null, specialRequirement: null, totalQty: null, expectedDate: null, remark: null };
    const created = await createOutsourceOrder(input, admin);
    await expect(createOutsourceOrder(input, admin)).resolves.toEqual(created);
    expect(await db.outsourceOrder.count({ where: { orderId: f.order.id } })).toBe(1);
    const after = await db.order.findUniqueOrThrow({ where: { id: f.order.id } });
    expect(after.status).toBe('CONFIRMED');
    expect(after.revision).toBe(before.revision);
    expect((await db.productionOperation.findFirstOrThrow({ where: { orderId: f.order.id } })).plannedQty.toString()).toBe('999');
  });
  it('prepares an unpacked print-only order for shipment through the shared completion gate', async () => {
    const f = await readyPending();
    await db.orderItem.updateMany({ where: { orderId: f.order.id }, data: { craft: 'PRINT', crafts: [], hasLocalFoil: false, frontFoilColors: [] } });
    await db.orderPackagingGroup.updateMany({ where: { orderId: f.order.id }, data: { mode: 'UNPACKED', actualBagCount: 0 } });
    const prepared = await db.$transaction(tx => prepareOrderForProductionInTx(tx, f.order.id, admin, new Date()));
    expect(prepared).toMatchObject({ ready: true, status: 'PACKING', notification: { payload: { orderId: f.order.id } } });
    expect(await db.productionOperation.count({ where: { orderId: f.order.id } })).toBe(0);
    expect((await db.order.findUniqueOrThrow({ where: { id: f.order.id } })).completedAt).not.toBeNull();
  });

  it.each([
    { args: ['--ids='], error: '--ids 不能包含空的工单编号' },
    { args: ['--ids=missing,  ', '--apply'], error: '--ids 不能包含空的工单编号' },
    { args: ['--ids=first', '--ids=second', '--apply'], error: '每项参数只能指定一次' },
    { args: ['--actor=second', '--ids=first'], error: '每项参数只能指定一次' },
    { args: ['--apply', '--apply', '--ids=first'], error: '每项参数只能指定一次' },
    { args: ['--apply'], error: '应用时必须指定已检查的工单' },
  ])('存量检查命令拒绝无效参数 $args', ({ args, error }) => {
    const result = spawnSync(process.execPath, [
      '--conditions=react-server', '--import', 'tsx', 'scripts/repair-legacy-production-entry.ts',
      `--actor=${admin.id}`, ...args,
    ], { encoding: 'utf8' });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(error);
    expect(result.stdout.trim()).toBe('');
  });

  it.each([
    'READY', 'PACKING', 'CHANGE', 'OUTSOURCE', 'PRICE', 'MISSING_LOG', 'HISTORICAL_OUTSOURCE',
    'MISSING_SCOPE', 'FROZEN_OUTSOURCE', 'NEW_STEP', 'SHIPPED', 'MISSING_ADDRESS', 'ADDRESS',
    'RECIPIENT', 'PHONE', 'EXPRESS', 'QUANTITY', 'MISSING_LINES', 'TWO_ADDRESSES', 'BLANK_SECOND_ADDRESS',
    'MISSING_PRIMARY', 'EXCESS_QUANTITY', 'WRONG_ITEM',
  ] as const)('存量重做只修复证据完整且无需生产的旧单（%s）', async scenario => {
    const source = await fixture();
    const { order } = await fixture(200);
    const orderId = order.id;
    const original = await db.order.update({ where: { id: source.order.id }, data: { status: 'SHIPPED', shippedAt: new Date() } });
    const address = { receiverName: '测试收件人', receiverPhone: '13800138000', receiverAddress: '测试地址' };
    await db.order.update({ where: { id: orderId }, data: {
      ...address, kind: 'REWORK', sourceOrderId: original.id, simpleProduction: false, status: 'SUBMITTED',
      settlementType: 'NO_CHARGE', billingMode: 'NO_CHARGE', confirmedFee: '0', totalAmount: '0',
      pricingStatus: 'AUTO_CONFIRMED', pricingConfirmedById: null,
    } });
    const oldCraft = scenario === 'HISTORICAL_OUTSOURCE'
      ? await db.craft.create({ data: { code: `OLD_${randomUUID()}`, name: `旧外协${randomUUID()}`, isOutsource: true } })
      : null;
    const item = { id: order.items[0].id };
    await db.orderItem.update({ where: item, data: { craft: 'PRINT', crafts: oldCraft ? [oldCraft.id] : [], hasLocalFoil: false, frontFoilColors: [], subtotal: '0' } });
    if (scenario !== 'PACKING') await db.orderPackagingGroup.updateMany({ where: { orderId }, data: { mode: 'UNPACKED', actualBagCount: 0, subtotal: '0' } });
    const twoAddresses = scenario === 'TWO_ADDRESSES' || scenario === 'BLANK_SECOND_ADDRESS';
    const quantity = scenario === 'QUANTITY' ? 199 : scenario === 'EXCESS_QUANTITY' ? 201 : 200;
    const orderItemId = scenario === 'WRONG_ITEM' ? source.order.items[0].id : item.id;
    await db.orderShipment.create({ data: {
      orderId, sequence: scenario === 'MISSING_PRIMARY' ? 2 : 1, ...address,
      ...(scenario === 'MISSING_ADDRESS' && { receiverAddress: ' ' }),
      ...(scenario === 'ADDRESS' && { receiverAddress: '另一处地址' }),
      ...(scenario === 'RECIPIENT' && { receiverName: '另一位收件人' }),
      ...(scenario === 'PHONE' && { receiverPhone: '13900139000' }),
      ...(scenario === 'EXPRESS' && { expressCode: 'SF' }),
      ...(scenario !== 'MISSING_LINES' && { lines: { create: { orderItemId, quantity: twoAddresses ? 120 : quantity } } }),
    } });
    if (twoAddresses) await db.orderShipment.create({ data: {
      orderId, sequence: 2, ...address, receiverName: '第二位收件人',
      receiverAddress: scenario === 'BLANK_SECOND_ADDRESS' ? ' ' : '第二处地址',
      lines: { create: { orderItemId: item.id, quantity: 80 } },
    } });
    if (scenario === 'MISSING_LOG') {
      await db.order.update({ where: { id: orderId }, data: { status: 'SCHEDULING', scheduledAt: new Date() } });
    } else {
      await db.$transaction(tx => activateProductionOperationsInTx(tx, orderId, admin));
    }
    if (oldCraft) {
      await db.order.update({ where: { id: orderId }, data: { requiresOutsource: false } });
      await db.orderItem.update({ where: item, data: { crafts: [] } });
    }
    if (scenario === 'MISSING_SCOPE') await db.order.update({ where: { id: orderId }, data: { outsourceScopeVersion: null } });
    if (scenario === 'FROZEN_OUTSOURCE') await db.order.update({ where: { id: orderId }, data: { outsourceCraftIds: ['prior-craft'] } });
    if (scenario === 'NEW_STEP') {
      const extra = await db.craft.create({ data: { code: `EXTRA_${randomUUID()}`, name: `变更工艺${randomUUID()}`, isOutsource: false } });
      await db.orderItem.update({ where: item, data: { crafts: [extra.id] } });
    }
    if (scenario === 'SHIPPED') await db.orderShipment.updateMany({ where: { orderId }, data: { status: 'SHIPPED', shippedAt: new Date() } });
    if (scenario === 'PRICE') await db.order.update({ where: { id: orderId }, data: { confirmedFee: '1.00' } });
    if (scenario === 'CHANGE') await db.orderChangeRequest.create({ data: { orderId, requesterId: admin.id, type: 'MODIFY', baseRevision: 1, baseWorkOrderVersion: 1, reason: '资料核对', beforeSnapshot: {}, proposedChanges: {} } });
    if (scenario === 'OUTSOURCE') await db.outsourceOrder.create({ data: { orderId, supplierName: '旧单外协测试', idempotencyKey: randomUUID(), orderItemIds: [order.items[0].id] } });
    const read = () => db.order.findUniqueOrThrow({ where: { id: orderId } });
    const before = await read();
    expect(before.status).toBe('SCHEDULING');
    const dry = await repairLegacyProductionEntry(orderId, admin);
    expect(await read()).toEqual(before);
    const ready = scenario === 'READY' || scenario === 'TWO_ADDRESSES';
    const attempts = await Promise.all([repairLegacyProductionEntry(orderId, admin, true), repairLegacyProductionEntry(orderId, admin, true)]);
    expect({ eligible: dry.eligible === true, changes: attempts.filter(result => result.changed).length }).toEqual({
      eligible: ready, changes: ready ? 1 : 0,
    });
    if (ready) expect(await read()).toMatchObject({ status: 'COMPLETED', completedAt: expect.any(Date), revision: before.revision + 1 });
    else expect(await read()).toEqual(before);
    expect(await db.order.findUniqueOrThrow({ where: { id: original.id } })).toEqual(original);
    expect(await db.orderLog.count({ where: { orderId, action: 'STATUS_CHANGE' } })).toBe(ready ? 1 : 0);
    expect(vi.mocked(dispatchNotification).mock.calls.filter(([event, payload]) => event === 'ORDER_COMPLETED' && 'orderId' in payload && payload.orderId === orderId)).toHaveLength(ready ? 1 : 0);
  });

  it('repairs legacy packing orders explicitly and idempotently, while dry-run and invalid prices never mutate', async () => {
    const f = await readyPending();
    await db.order.update({ where: { id: f.order.id }, data: { status: 'CONFIRMED' } });
    await db.orderItem.updateMany({ where: { orderId: f.order.id }, data: { craft: 'PRINT', crafts: [], hasLocalFoil: false, frontFoilColors: [] } });
    await expect(repairLegacyProductionEntry(f.order.id, admin)).resolves.toMatchObject({ eligible: true, changed: false, before: 'CONFIRMED', after: 'CONFIRMED' });
    expect(await db.productionOperation.count({ where: { orderId: f.order.id } })).toBe(0);
    await expect(repairLegacyProductionEntry(f.order.id, worker, true)).rejects.toThrow('无权');
    await expect(repairLegacyProductionEntry(f.order.id, admin, true)).resolves.toMatchObject({ changed: true, after: 'RELEASED' });
    const after = await db.order.findUniqueOrThrow({ where: { id: f.order.id } });
    expect(after.revision).toBe(f.order.revision + 1);
    await expect(repairLegacyProductionEntry(f.order.id, admin, true)).resolves.toMatchObject({ changed: false });
    expect((await db.order.findUniqueOrThrow({ where: { id: f.order.id } })).revision).toBe(after.revision);
    expect(await db.productionOperation.count({ where: { orderId: f.order.id } })).toBe(1);
    expect(vi.mocked(dispatchNotification).mock.calls.filter(([event, payload]) => event === 'ORDER_SCHEDULED' && 'orderId' in payload && payload.orderId === f.order.id)).toHaveLength(1);
    const bad = await readyPending();
    await db.order.update({ where: { id: bad.order.id }, data: { purpose: 'SAMPLE_SHIPMENT', totalAmount: '999' } });
    await expect(repairLegacyProductionEntry(bad.order.id, admin, true)).resolves.toMatchObject({ changed: false, issues: expect.arrayContaining(['费用明细与工单合计不一致，请先核对费用']) });
  });
  it('ships a legacy confirmed sample directly, rejecting stale versions before preparation and replaying safely', async () => {
    const f = await readyPending();
    let order = await db.order.update({ where: { id: f.order.id }, data: { status: 'DRAFT', purpose: 'SAMPLE_SHIPMENT', isSfCollect: true } });
    const shipment = await db.orderShipment.create({ data: { orderId: order.id, sequence: 1, receiverName: '寄样验收', receiverPhone: '13800000000', receiverAddress: '广东省广州市测试路', destinationProvince: '广东',
      lines: { create: { orderItemId: f.order.items[0].id, quantity: 1000 } } } });
    await db.$transaction(async tx => {
      let token: string | null = null;
      try { await finalizeSampleOrderInTx(tx, order.id, admin.id, new Date(), token); }
      catch (error) { if (error instanceof SampleQuoteChangedError) token = error.quote.quoteToken; else throw error; }
      const quote = await finalizeSampleOrderInTx(tx, order.id, admin.id, new Date(), token);
      await tx.order.update({ where: { id: order.id }, data: { status: 'CONFIRMED', confirmedFee: quote.quotedFee } });
    });
    order = await db.order.findUniqueOrThrow({ where: { id: order.id } });
    const command = { expectedRevision: order.revision, expectedEditVersion: order.editVersion, expectedWorkOrderVersion: order.workOrderVersion, expectedPriceRevision: order.priceRevision,
      idempotencyKey: randomUUID(), trackingNo: 'SF-LEGACY-SAMPLE', shipments: [{ shipmentId: shipment.id, trackingNo: 'SF-LEGACY-SAMPLE', weightKg: null }] };
    await expect(shipOrder(order.id, admin, { ...command, expectedRevision: order.revision + 1 })).rejects.toThrow();
    expect((await db.order.findUniqueOrThrow({ where: { id: order.id } })).status).toBe('CONFIRMED');
    await expect(shipOrder(order.id, admin, command)).resolves.toMatchObject({ status: 'SHIPPED' });
    await expect(shipOrder(order.id, admin, command)).resolves.toMatchObject({ idempotentReplay: true });
    expect(await db.productionJob.count({ where: { orderId: order.id } })).toBe(0);
    expect(await db.productionOperation.count({ where: { orderId: order.id } })).toBe(0);
  });
  it('atomically publishes, replays after printing, rejects a different payload, and enforces personal scan ownership', async () => {
    const f = await assigned();
    await expect(publishProductionDispatch(f.request, admin)).resolves.toEqual([f.order.id]);
    expect(await db.productionJob.count({ where: { orderId: f.order.id } })).toBe(1);
    expect(await db.orderPrintJob.count({ where: { orderId: f.order.id } })).toBe(1);
    await expect(publishProductionDispatch({ ...f.request, orders: [{ ...f.request.orders[0], assignments: Object.fromEntries(Object.keys(f.request.orders[0].assignments).map(key => [key, collaborator.id])) }] }, admin)).rejects.toThrow('变化');
    expect(await resolveWorkerWorkOrderScan(f.order.orderNo, collaborator)).toBeNull();
    expect((await resolveWorkerWorkOrderScan(f.order.orderNo, worker))?.defaultTaskId).toBe(f.job.id);
    await expect(registerProductionCompletion(completion(f.job), collaborator)).rejects.toThrow('未安排');
    await expect(reportProductionOperation({ operationId: f.job.operationId!, completedQty: 1, defectQty: 0, reworkQty: 0, idempotencyKey: randomUUID() }, worker)).rejects.toThrow('已安排');
  });
  it('publishes a five-order selection atomically and replays without duplicate jobs or print requests', async () => {
    worker = await newWorker();
    const fixtures = [];
    for (let i = 0; i < 5; i++) fixtures.push(await fixture());
    const input = { requestKey: randomUUID(), orders: fixtures.flatMap(row => row.request.orders) };
    const ids = fixtures.map(row => row.order.id);
    await publishProductionDispatch(input, admin); await publishProductionDispatch(input, admin);
    expect(await db.productionJob.count({ where: { orderId: { in: ids }, workerId: worker.id } })).toBe(5);
    expect(await db.orderPrintJob.count({ where: { orderId: { in: ids } } })).toBe(5);
    expect(await db.order.count({ where: { id: { in: ids }, status: 'RELEASED' } })).toBe(5);
  });
  it('rolls back every order when one worker assignment is invalid', async () => {
    const a = await fixture(); const b = await fixture();
    b.request.orders[0].assignments = Object.fromEntries(Object.keys(b.request.orders[0].assignments).map(key => [key, admin.id]));
    await expect(publishProductionDispatch({ requestKey: randomUUID(), orders: [...a.request.orders, ...b.request.orders] }, admin)).rejects.toThrow('师傅');
    expect(await db.productionJob.count({ where: { orderId: { in: [a.order.id, b.order.id] } } })).toBe(0);
    expect((await db.order.findUniqueOrThrow({ where: { id: a.order.id } })).status).toBe('CONFIRMED');
  });
  it('counts real production once under worker/backfill competition and ignores packing registration', async () => {
    const f = await assigned();
    const result = await Promise.allSettled([registerProductionCompletion(completion(f.job), worker), registerProductionCompletion({ ...completion(f.job), mode: 'BACKFILL', workDate: todayShanghai(), reason: '忘记扫码' }, admin)]);
    expect(result.some(row => row.status === 'fulfilled')).toBe(true);
    const order = await db.order.findUniqueOrThrow({ where: { id: f.order.id } });
    expect(order.status).toBe('PACKING'); expect(order.completedAt).not.toBeNull();
    expect(await db.productionWage.count({ where: { jobId: f.job.id } })).toBe(1);
    expect(await db.productionWageEntry.count({ where: { wage: { jobId: f.job.id } } })).toBe(1);
    expect((await db.productionOperation.findFirstOrThrow({ where: { orderId: f.order.id, operationType: 'PACKING' } })).status).toBe('PENDING');
  });
  it('rejects a worker per-item split; the worker registers the total and the order items keep their planned split', async () => {
    const f = await fixture();
    const craft = await db.craft.findUniqueOrThrow({ where: { code: 'FLAT_FOIL_PARTIAL' } });
    const second = await db.orderItem.create({ data: { orderId: f.order.id, name: '验收款B', sequence: 2, quantity: 1000, craft: 'PARTIAL', pricingRoute: 'CUSTOM_SINGLE_FLAT_FOIL', productStructure: 'STANDARD_ENVELOPE', foilTechnique: 'FLAT', frontFoilColors: ['亚金'], crafts: [craft.id], paperType: '珠光纸' } });
    await db.orderPackagingGroup.create({ data: { orderId: f.order.id, sequence: 2, mode: 'SINGLE_STYLE', actualBagCount: 1000, lines: { create: { orderItemId: second.id, unitsPerBag: 1 } } } });
    const { targets } = await currentDispatchTargets(db, f.order.id);
    await publishProductionDispatch({ requestKey: randomUUID(), orders: [{ ...f.request.orders[0], assignments: Object.fromEntries(targets.map(target => [target.key, worker.id])) }] }, admin);
    const job = await db.productionJob.findFirstOrThrow({ where: { orderId: f.order.id } });
    expect(job.plannedQty.toString()).toBe('2000');
    const [first] = f.order.items;
    // 业主 2026-10-01：师傅不逐款登记，逐款数量按工单、由管理员核定。
    await expect(registerProductionCompletion({ ...completion(job, '2000'), itemQuantities: { [first.id]: '0', [second.id]: '2000' }, reason: '只做了 B 款' }, worker)).rejects.toThrow('逐款数量由管理员核定');
    const untouched = await db.productionJob.findUniqueOrThrow({ where: { id: job.id } });
    expect(untouched.status).toBe('PENDING');
    expect(await db.productionWage.count({ where: { jobId: job.id } })).toBe(0);
    await registerProductionCompletion(completion(untouched, '2000'), worker);
    const done = await db.productionJob.findUniqueOrThrow({ where: { id: job.id } });
    expect(done.status).toBe('COMPLETED');
    expect((done.snapshot as { actualItemQuantities?: unknown }).actualItemQuantities).toEqual({ [first.id]: '1000', [second.id]: '1000' });
  });
  it('holds altered quantity without wages, rejects bypass, then approves exactly once', async () => {
    const f = await assigned();
    await registerProductionCompletion({ ...completion(f.job, '990'), reason: '核对实际成品' }, worker);
    expect(await db.productionWage.count({ where: { jobId: f.job.id } })).toBe(0);
    expect((await db.order.findUniqueOrThrow({ where: { id: f.order.id } })).status).toBe('RELEASED');
    const pending = await db.productionJob.findUniqueOrThrow({ where: { id: f.job.id } });
    await expect(registerProductionCompletion(completion(pending), worker)).rejects.toThrow('待审批');
    await registerProductionCompletion({ ...completion(pending, '990'), mode: 'APPROVE', reason: '核实成品 990 个' }, admin);
    expect((await db.productionWage.findFirstOrThrow({ where: { jobId: f.job.id } })).amount?.toString()).toBe('198');
  });
  it('preserves original wages, inherits ownership and registers only added quantity with pending manual wages', async () => {
    const f = await assigned(); await registerProductionCompletion(completion(f.job), worker);
    const original = await db.productionWage.findFirstOrThrow({ where: { jobId: f.job.id } });
    await db.$transaction(async tx => {
      await tx.orderItem.update({ where: { id: f.order.items[0].id }, data: { quantity: 1300 } });
      await tx.orderPackagingGroup.updateMany({ where: { orderId: f.order.id }, data: { actualBagCount: 1300 } });
      await tx.order.update({ where: { id: f.order.id }, data: { workOrderVersion: 2, completedAt: null } });
      await activateProductionOperationsInTx(tx, f.order.id, admin, undefined, { targetStatus: 'PACKING', allowVersionRematerialization: true });
    });
    const job = await db.productionJob.findFirstOrThrow({ where: { orderId: f.order.id, workOrderVersion: 2 } });
    expect(job.workerId).toBe(worker.id); expect(job.plannedQty.toString()).toBe('300'); expect(job.manualPricing).toBe(true);
    await expect(registerProductionCompletion(completion(f.job), worker)).rejects.toThrow('改版');
    await registerProductionCompletion(completion(job, '300'), worker);
    expect((await db.productionWage.findUniqueOrThrow({ where: { id: original.id } })).amount?.toString()).toBe(original.amount?.toString());
    const pending = await db.productionWage.findFirstOrThrow({ where: { jobId: job.id } }); expect(pending.amount).toBeNull();
    const nextDay = new Date(Date.now() + 86400000);
    await expect(lockPieceworkSettlement({ reporterId: worker.id, workDate: todayShanghai(), actor: admin, now: nextDay })).rejects.toThrow('待补录');
    const input = { jobId: job.id, requestKey: randomUUID(), reason: '改版实际生产提成', allocations: [{ workerId: worker.id, amount: '7', expectedRevision: pending.revision }, { workerId: collaborator.id, amount: '5', expectedRevision: -1 }] };
    await allocateProductionWages(input, admin); await allocateProductionWages(input, admin);
    const receipt = await lockPieceworkSettlement({ reporterId: collaborator.id, workDate: todayShanghai(), actor: admin, now: nextDay });
    // 业主 2026-10-06：按师傅每日保底，原提成不可被改写。
    expect(receipt.reportAmount).toBe('5.00');
    const own = await getPieceworkSettlementDetail(receipt.id, collaborator);
    expect(own?.productionWages).toHaveLength(1);
    expect(own?.productionWages[0]?.workerId).toBe(collaborator.id);
    expect(own?.productionWages[0]?.job.order.orderNo).toBe(f.order.orderNo);
    expect(own?.productionWages[0]?.entries.map(row => row.amount.toFixed(2))).toEqual(['5.00']);
    expect(own?.productionWages[0]?.entries[0]).not.toHaveProperty('snapshot');
    expect(await getPieceworkSettlementDetail(receipt.id, worker)).toBeNull();
    expect(receipt.payableAmount).toBe(todayShanghai() >= '2026-10-06' ? '100.00' : '5.00'); expect(receipt.reportCount).toBe(1);
    // 业主 2026-12-04 规则 4：协作者该日已锁定，只能按已结算基线增加，增加部分另记待补发。
    const settledInput = (collaboratorAmount: string, expectedSettledAmount?: string | null) => ({ ...input, requestKey: randomUUID(),
      allocations: input.allocations.map(row => row.workerId === worker.id ? { ...row, expectedRevision: 1 } : { ...row, amount: collaboratorAmount, expectedRevision: 0, ...(expectedSettledAmount === undefined ? {} : { expectedSettledAmount }) }) });
    const frozen = await db.pieceworkSettlement.findUniqueOrThrow({ where: { id: receipt.id } });
    await expect(allocateProductionWages(settledInput('25'), admin)).rejects.toThrow('刷新');
    await expect(allocateProductionWages(settledInput('4', '5.00'), admin)).rejects.toThrow('只能增加');
    const raise = settledInput('25', '5.00');
    await allocateProductionWages(raise, admin); await allocateProductionWages(raise, admin);
    const supplements = await db.productionWageSupplement.findMany({ where: { jobId: job.id } });
    expect(supplements).toHaveLength(1);
    expect(supplements[0]).toMatchObject({ workerId: collaborator.id, settlementId: receipt.id, status: 'DUE' });
    expect(supplements[0].commissionAmount.toFixed(2)).toBe('20.00');
    expect(supplements[0].previousAmount.toFixed(2)).toBe('5.00');
    expect(supplements[0].expectedAmount?.toFixed(2)).toBe(todayShanghai() >= '2026-10-06' ? '0.00' : '20.00');
    expect(await db.pieceworkSettlement.findUniqueOrThrow({ where: { id: receipt.id } })).toEqual(frozen);
    const settledWage = await db.productionWage.findFirstOrThrow({ where: { jobId: job.id, workerId: collaborator.id } });
    expect(settledWage).toMatchObject({ settlementId: receipt.id }); expect(settledWage.amount?.toFixed(2)).toBe('5.00');
  });
  it('reverses only an unsettled erroneous registration and permits a fresh registration without duplicating wages', async () => {
    const f = await assigned(); await registerProductionCompletion(completion(f.job), worker);
    const completed = await db.productionJob.findUniqueOrThrow({ where: { id: f.job.id } });
    const input = { jobId: f.job.id, revision: completed.revision, requestKey: randomUUID(), reason: '未实际生产，误扫码', notActuallyProduced: true as const };
    await correctProductionRegistration(input, admin); await correctProductionRegistration(input, admin);
    const reopened = await db.productionJob.findUniqueOrThrow({ where: { id: f.job.id } });
    expect(reopened.status).toBe('PENDING');
    expect((await db.productionWage.findFirstOrThrow({ where: { jobId: f.job.id } })).amount?.toString()).toBe('0');
    expect(await db.productionWageEntry.count({ where: { wage: { jobId: f.job.id } } })).toBe(2);
    await registerProductionCompletion(completion(reopened), worker);
    expect((await db.productionWage.findFirstOrThrow({ where: { jobId: f.job.id } })).amount?.toString()).toBe('200');
    expect(await db.productionWage.count({ where: { jobId: f.job.id } })).toBe(1);
    expect(await db.productionWageEntry.count({ where: { wage: { jobId: f.job.id } } })).toBe(3);
    await expect(db.productionWageEntry.updateMany({ where: { wage: { jobId: f.job.id } }, data: { reason: 'rewrite' } })).rejects.toThrow();
    await expect(db.productionWage.updateMany({ where: { jobId: f.job.id }, data: { amount: '1' } })).rejects.toThrow();
    await expect(db.productionJob.update({ where: { id: f.job.id }, data: { workerId: collaborator.id } })).rejects.toThrow();
  });
  it('撤销当天唯一登记后仍可补考勤，半天保底只结算一次', async () => {
    const owner = await newWorker();
    await db.user.update({ where: { id: owner.id }, data: { employmentType: 'FULL_TIME' } });
    const f = await fixture();
    for (const source of Object.keys(f.request.orders[0].assignments)) f.request.orders[0].assignments[source] = owner.id;
    await publishProductionDispatch(f.request, admin);
    const job = await db.productionJob.findFirstOrThrow({ where: { orderId: f.order.id } });
    await registerProductionCompletion(completion(job), owner);
    const completed = await db.productionJob.findUniqueOrThrow({ where: { id: job.id } });
    const workDate = completed.workDate!.toISOString().slice(0, 10);
    const input = { reporterId: owner.id, workDate, actor: admin, now: new Date(completed.workDate!.getTime() + 86400000) };
    await correctProductionRegistration({ jobId: job.id, revision: completed.revision, requestKey: randomUUID(), reason: '登记错误', notActuallyProduced: true }, admin);
    expect((await getPieceworkSettlementDay(input)).candidates).toEqual([]);
    await expect(lockPieceworkSettlement(input)).rejects.toMatchObject({ code: 'NO_REPORTS' });
    expect(await db.pieceworkSettlement.count({ where: { reporterId: owner.id } })).toBe(0);
    await recordAttendance(owner.id, workDate, { normalHours: 4, otHours: 0, workUnits: 0.5 }, admin);
    expect((await lockPieceworkSettlement(input)).payableAmount).toBe('100.00');
    expect((await lockPieceworkSettlement(input)).idempotentReplay).toBe(true);
  });
  it('撤销误报后重新登记并再次分配提成，0 元协作者仍保留更正标记、不触发日薪保底', async () => {
    const owner = await newWorker(); const helper = await newWorker();
    const f = await fixture();
    for (const source of Object.keys(f.request.orders[0].assignments)) f.request.orders[0].assignments[source] = owner.id;
    await publishProductionDispatch(f.request, admin);
    const job = await db.productionJob.findFirstOrThrow({ where: { orderId: f.order.id } });
    await registerProductionCompletion(completion(job), owner);
    const ownerWage = await db.productionWage.findFirstOrThrow({ where: { jobId: job.id, workerId: owner.id } });
    await allocateProductionWages({ jobId: job.id, requestKey: randomUUID(), reason: '误加协作师傅', allocations: [
      { workerId: owner.id, amount: '180', expectedRevision: ownerWage.revision }, { workerId: helper.id, amount: '20', expectedRevision: -1 }] }, admin);
    const completed = await db.productionJob.findUniqueOrThrow({ where: { id: job.id } });
    const workDate = completed.workDate!.toISOString().slice(0, 10);
    await correctProductionRegistration({ jobId: job.id, revision: completed.revision, requestKey: randomUUID(), reason: '整单未实际生产', notActuallyProduced: true }, admin);
    await registerProductionCompletion(completion(await db.productionJob.findUniqueOrThrow({ where: { id: job.id } })), owner);
    const rows = await db.productionWage.findMany({ where: { jobId: job.id } });
    const revisionOf = (id: string) => rows.find(row => row.workerId === id)!.revision;
    // 管理员只调整负责人的提成，已撤销的协作者只能保留 0 元（已保存的参与人不能删除）。
    await allocateProductionWages({ jobId: job.id, requestKey: randomUUID(), reason: '核对负责人提成', allocations: [
      { workerId: owner.id, amount: '190', expectedRevision: revisionOf(owner.id) }, { workerId: helper.id, amount: '0', expectedRevision: revisionOf(helper.id) }] }, admin);
    const helperWage = await db.productionWage.findFirstOrThrow({ where: { jobId: job.id, workerId: helper.id } });
    expect(helperWage.amount?.toString()).toBe('0');
    expect(helperWage.snapshot).toMatchObject({ correction: { notActuallyProduced: true } });
    const input = { reporterId: helper.id, workDate, actor: admin, now: new Date(completed.workDate!.getTime() + 86400000) };
    await expect(lockPieceworkSettlement(input)).rejects.toMatchObject({ code: 'NO_REPORTS' });
    expect(await db.pieceworkSettlement.count({ where: { reporterId: helper.id } })).toBe(0);
  });
  it('已发 100 元日薪后，多次补登记只增加超出保底的提成', async () => {
    const owner = await newWorker();
    const day = todayShanghai();
    const date = new Date(`${day}T00:00:00Z`);
    await db.attendance.create({ data: { workerId: owner.id, date, workUnits: 1, roleSnapshot: 'WORKER', workerTypeSnapshot: 'MACHINE', identitySnapshotVerified: true, createdById: admin.id } });
    const locked = await lockPieceworkSettlement({ reporterId: owner.id, workDate: day, actor: admin, now: new Date(Date.now() + 86400000) });
    expect(locked.payableAmount).toBe('100.00');
    for (const expected of ['100.00', '200.00']) {
      const f = await fixture();
      f.request.orders[0].assignments = Object.fromEntries(Object.keys(f.request.orders[0].assignments).map(key => [key, owner.id]));
      await publishProductionDispatch(f.request, admin);
      const job = await db.productionJob.findFirstOrThrow({ where: { orderId: f.order.id, operationId: { not: null } } });
      const input = { ...completion(job), mode: 'BACKFILL' as const, workDate: day, reason: '日薪结算后补登记', confirmedSettledDay: true };
      await registerProductionCompletion(input, admin);
      await registerProductionCompletion(input, admin);
      const review = await db.productionFactReview.findUniqueOrThrow({ where: { jobId: job.id } });
      expect(review.evidence).toMatchObject({ lateCommissionAmount: '200.00', expectedAmount: expected, frozenPayable: '100.00' });
      expect(await db.productionWage.count({ where: { jobId: job.id } })).toBe(0);
    }
    expect((await db.pieceworkSettlement.findUniqueOrThrow({ where: { id: locked.id } })).payableAmount.toFixed(2)).toBe('100.00');
  });
  it('allows a reasoned quantity correction before completion and preserves the original request', async () => {
    const f = await assigned(); await registerProductionCompletion({ ...completion(f.job, '990'), reason: '实际数量待核对' }, worker);
    const pending = await db.productionJob.findUniqueOrThrow({ where: { id: f.job.id } });
    await expect(lockPieceworkSettlement({ reporterId: worker.id, workDate: todayShanghai(), actor: admin, now: new Date(Date.now() + 86400000) })).rejects.toThrow('数量待审批');
    await expect(registerProductionCompletion({ ...completion(pending, '999'), mode: 'APPROVE', reason: '' }, admin)).rejects.toThrow('说明');
    await registerProductionCompletion({ ...completion(pending, '999'), mode: 'APPROVE', reason: '逐箱复核为 999' }, admin);
    const completed = await db.productionJob.findUniqueOrThrow({ where: { id: f.job.id } });
    expect(completed.completedQty?.toString()).toBe('999'); expect(completed.requestedQty?.toString()).toBe('990');
    expect((await db.productionWage.findFirstOrThrow({ where: { jobId: f.job.id } })).amount?.toString()).toBe('199.8');
    await expect(registerProductionCompletion({ ...completion(pending, '990'), mode: 'APPROVE', reason: '旧页面' }, admin)).rejects.toThrow('变化');
  });
  it('requires explicit no-production evidence to reject and preserves the original request in audit', async () => {
    const f = await assigned(); await registerProductionCompletion({ ...completion(f.job, '990'), reason: '误报数量' }, worker);
    const pending = await db.productionJob.findUniqueOrThrow({ where: { id: f.job.id } });
    await expect(registerProductionCompletion({ ...completion(pending, '990'), mode: 'REJECT', reason: '未核实' }, admin)).rejects.toThrow('没有实际生产');
    await registerProductionCompletion({ ...completion(pending, '990'), mode: 'REJECT', reason: '已向原师傅核实未开工', notActuallyProduced: true }, admin);
    const reset = await db.productionJob.findUniqueOrThrow({ where: { id: f.job.id } });
    expect(reset.status).toBe('PENDING'); expect(reset.workDate).toBeNull();
    expect(await db.productionWage.count({ where: { jobId: f.job.id } })).toBe(0);
    expect((await db.orderLog.findFirstOrThrow({ where: { orderId: f.order.id, action: 'PRODUCTION_QUANTITY_REJECTED' } })).changedFields).toMatchObject({ requestedQty: '990', workDate: todayShanghai(), notActuallyProduced: true });
    await registerProductionCompletion(completion(reset), worker);
  });
  it('rejects an approval that also declares no production, then keeps explicit rejection and a single valid approval', async () => {
    const f = await assigned(); await registerProductionCompletion({ ...completion(f.job, '999'), reason: '申报 999 个' }, worker);
    const pending = await db.productionJob.findUniqueOrThrow({ where: { id: f.job.id } });
    const contradictory = { ...completion(pending, '999'), mode: 'APPROVE' as const, reason: '已核实未生产，请驳回本次误报', notActuallyProduced: true };
    await expect(registerProductionCompletion(contradictory, admin)).rejects.toThrow('没有实际生产');
    expect(await db.productionJob.findUniqueOrThrow({ where: { id: f.job.id } })).toEqual(pending);
    expect(await db.productionWage.count({ where: { jobId: f.job.id } })).toBe(0);
    expect(await db.orderLog.count({ where: { orderId: f.order.id, action: 'PRODUCTION_REGISTERED' } })).toBe(0);
    await expect(registerProductionCompletion({ ...contradictory, mode: 'REJECT', confirmedAdditionalProduction: true }, admin)).rejects.toThrow('额外实际生产');
    await registerProductionCompletion({ ...contradictory, mode: 'REJECT' }, admin);
    const reset = await db.productionJob.findUniqueOrThrow({ where: { id: f.job.id } });
    expect(reset).toMatchObject({ status: 'PENDING', completedQty: null, requestedQty: null });
    expect(await db.productionWage.count({ where: { jobId: f.job.id } })).toBe(0);
    await registerProductionCompletion({ ...completion(reset, '999'), reason: '实际完成 999 个' }, worker);
    const again = await db.productionJob.findUniqueOrThrow({ where: { id: f.job.id } });
    const approval = { ...completion(again, '999'), mode: 'APPROVE' as const, reason: '逐箱核实 999 个' };
    await registerProductionCompletion(approval, admin);
    await expect(registerProductionCompletion(approval, admin)).resolves.toMatchObject({ status: 'COMPLETED' });
    const entries = await db.productionWageEntry.findMany({ where: { wage: { jobId: f.job.id } } });
    expect(entries.map(entry => entry.amount.toString())).toEqual(['199.8']);
  });
  it('rejects stale reassignment and non-admin publication', async () => {
    const f = await assigned();
    await expect(publishProductionDispatch({ ...f.request, requestKey: randomUUID() }, admin)).rejects.toThrow('已修改');
    await expect(publishProductionDispatch({ ...f.request, requestKey: randomUUID() }, worker)).rejects.toThrow('管理员');
  });
  it('permits administrator backfill for an inactive historical owner but blocks that worker', async () => {
    const savedWorker = worker;
    worker = await newWorker();
    try {
      const f = await assigned();
      await db.user.update({ where: { id: worker.id }, data: { isActive: false } });
      await expect(registerProductionCompletion(completion(f.job), worker)).rejects.toThrow('未安排');
      await registerProductionCompletion({ ...completion(f.job), mode: 'BACKFILL', reason: '已离职师傅当日忘记扫码', workDate: todayShanghai() }, admin);
      expect((await db.productionWage.findFirstOrThrow({ where: { jobId: f.job.id } })).workerId).toBe(worker.id);
    } finally { worker = savedWorker; }
  });
  it('keeps text-only revision complete and creates a new manual-priced task for changed artwork', async () => {
    const f = await assigned(); await registerProductionCompletion(completion(f.job), worker);
    async function revise(version: number, artworkVersion: string | null) {
      await db.$transaction(async tx => {
        await tx.orderItem.update({ where: { id: f.order.items[0].id }, data: { name: '文字修改', ...(artworkVersion ? { artworkVersion } : {}) } });
        await tx.order.update({ where: { id: f.order.id }, data: { workOrderVersion: version } });
        await activateProductionOperationsInTx(tx, f.order.id, admin, undefined, { targetStatus: 'PACKING', allowVersionRematerialization: true });
      });
      return db.productionJob.findFirstOrThrow({ where: { orderId: f.order.id, workOrderVersion: version } });
    }
    const carried = await revise(2, null);
    expect(carried.status).toBe('CARRIED'); expect(carried.plannedQty.toString()).toBe('0');
    const changed = await revise(3, '新版设计');
    expect(changed.status).toBe('PENDING'); expect(changed.plannedQty.toString()).toBe('1000'); expect(changed.workerId).toBe(worker.id);
    expect((await db.order.findUniqueOrThrow({ where: { id: f.order.id } })).status).toBe('RELEASED');
    const original = await db.productionJob.findUniqueOrThrow({ where: { id: f.job.id } });
    await expect(correctProductionRegistration({ jobId: original.id, revision: original.revision, requestKey: randomUUID(), reason: '已改版不能冲回真实生产', notActuallyProduced: true }, admin)).rejects.toThrow('后续生产');
    expect((await db.productionWage.findFirstOrThrow({ where: { jobId: original.id } })).amount?.toString()).toBe('200');
  });

  it('inherits a shipped order owner onto its separate redo and keeps manual pending wages out of shipping gates', async () => {
    const original = await assigned(); await registerProductionCompletion(completion(original.job), worker);
    await db.order.update({ where: { id: original.order.id }, data: { status: 'SHIPPED', shippedAt: new Date() } });
    const redo = await fixture(200);
    await db.$transaction(async tx => {
      await tx.order.update({ where: { id: redo.order.id }, data: { kind: 'REWORK', sourceOrderId: original.order.id, settlementType: 'NO_CHARGE', billingMode: 'NO_CHARGE', pricingStatus: 'AUTO_CONFIRMED', pricingConfirmedById: null, confirmedFee: '0', totalAmount: '0' } });
      await tx.orderItem.update({ where: { id: redo.order.items[0].id }, data: { pricingSnapshot: { source: 'FREE_REWORK', version: 1, sourceOrderId: original.order.id, sourceOrderItemId: original.order.items[0].id } } });
      await tx.orderShipment.create({ data: { orderId: redo.order.id, sequence: 1, receiverName: '测试收件人', receiverPhone: '13800138000', receiverAddress: '测试地址', lines: { create: { orderItemId: redo.order.items[0].id, quantity: 200 } } } });
      await activateProductionOperationsInTx(tx, redo.order.id, admin, undefined, { targetStatus: 'RELEASED' });
    });
    const job = await db.productionJob.findFirstOrThrow({ where: { orderId: redo.order.id } });
    expect(job.workerId).toBe(worker.id); expect(job.manualPricing).toBe(true);
    await registerProductionCompletion(completion(job, '200'), worker);
    expect((await db.productionWage.findFirstOrThrow({ where: { jobId: job.id } })).amount).toBeNull();
    await db.$transaction(async tx => { await expect(assertShipOrderReadinessInTx(tx, { orderId: redo.order.id, workOrderVersion: 1, settlementType: 'NO_CHARGE', isVersionedCommand: false, hasSubmittedShipmentDetails: true, simpleProduction: true, requiresOutsource: false, outsourceCraftIds: [], outsourceScopeVersion: null })).resolves.toHaveLength(1); });
    const ready = await db.order.findUniqueOrThrow({ where: { id: redo.order.id }, include: { shipments: true } });
    const shipmentInput = { orderId: ready.id, shipmentId: ready.shipments[0].id, expectedVersion: ready.shipments[0].registrationVersion, expectedRevision: ready.revision, expectedEditVersion: ready.editVersion, expectedWorkOrderVersion: ready.workOrderVersion, expectedPriceRevision: ready.priceRevision, idempotencyKey: randomUUID(), trackingNo: 'TEST12345', carrierCode: 'ZTO' as const, carrierName: '', confirm: true };
    await registerShipment(shipmentInput, admin); await registerShipment(shipmentInput, admin);
    expect((await db.orderShipment.findUniqueOrThrow({ where: { id: shipmentInput.shipmentId } })).status).toBe('SHIPPED');
    expect((await db.productionWage.findFirstOrThrow({ where: { jobId: job.id } })).amount).toBeNull();
    expect((await db.order.findUniqueOrThrow({ where: { id: original.order.id } })).status).toBe('SHIPPED');
    expect((await db.productionWage.findFirstOrThrow({ where: { jobId: original.job.id } })).amount?.toString()).toBe('200');
  });

  it('creates a reprint task when a printed but unproduced order changes owner', async () => {
    const f = await assigned();
    // 业主 2026-10-02 点打印即记已打印：走真实打印页的「渲染 → 记录」。
    const baseUrl = 'http://localhost:3000';
    const renderPage = async () => newPrintPageAttempt((await getOrderForPrint(f.order.id, admin, baseUrl))!, (await getSetting('factory_name')).name);
    const firstPage = await renderPage();
    await expect(recordPrintPage(firstPage, admin, baseUrl)).resolves.toBe('MARKED');
    const stalePage = await renderPage();
    const current = await db.order.findUniqueOrThrow({ where: { id: f.order.id } });
    const newOwner = await newWorker();
    // 纸上只印师傅姓名：换成不同姓名的师傅，纸面内容才真的不同。
    await db.user.update({ where: { id: newOwner.id }, data: { displayName: '接手师傅' } });
    const request = { requestKey: randomUUID(), orders: [{ ...f.request.orders[0], revision: current.revision, assignments: Object.fromEntries(Object.keys(f.request.orders[0].assignments).map(key => [key, newOwner.id])) }] };
    await expect(publishProductionDispatch(request, admin)).rejects.toThrow('尚未生产');
    await reviewProductionFact({ jobId: f.job.id, jobRevision: f.job.revision, reviewRevision: -1, mode: 'UNPRODUCED', reason: '原师傅确认尚未开工', notActuallyProduced: true }, admin);
    await publishProductionDispatch(request, admin); await publishProductionDispatch(request, admin);
    expect((await db.productionJob.findUniqueOrThrow({ where: { id: f.job.id } })).workerId).toBe(newOwner.id);
    expect(await db.orderPrintJob.count({ where: { orderId: f.order.id, state: 'PENDING', printKind: 'REPRINT' } })).toBe(1);
    // 同版本换师傅：仍开着的旧打印页（纸上是原师傅）关闭打印对话框，不能把新的补打任务记为已打印；
    // 第一页记录响应丢失后的重试只返回原结果，不认领新的补打任务；按新内容打开的打印页才能记录。
    await expect(recordPrintPage(stalePage, admin, baseUrl)).resolves.toBe('STALE');
    await expect(recordPrintPage(firstPage, admin, baseUrl)).resolves.toBe('MARKED');
    const reprint = await db.orderPrintJob.findFirstOrThrow({ where: { orderId: f.order.id, state: 'PENDING', printKind: 'REPRINT' } });
    expect(await db.orderPrintJob.count({ where: { requestJobId: reprint.id } })).toBe(0);
    const freshPage = await renderPage();
    expect(freshPage.contentKey).not.toBe(stalePage.contentKey);
    await expect(recordPrintPage(freshPage, admin, baseUrl)).resolves.toBe('MARKED');
    expect(await db.orderPrintJob.count({ where: { requestJobId: reprint.id, state: 'PRINTED' } })).toBe(1);
    // 本版本已打印后再打开的打印页记为 ALREADY_PRINTED 并入账；之后新建的手动补打任务，
    // 不会被这一页（或已记过的页）的重试认领，只有新打开的打印页才能记录它。
    const reopened = await renderPage();
    await expect(recordPrintPage(reopened, admin, baseUrl)).resolves.toBe('ALREADY_PRINTED');
    const manual = await createNextOrderPrintRequest({ orderId: f.order.id, workOrderVersion: freshPage.workOrderVersion, reason: '补打一份', idempotencyKey: randomUUID() }, admin);
    await expect(recordPrintPage(reopened, admin, baseUrl)).resolves.toBe('ALREADY_PRINTED');
    await expect(recordPrintPage(freshPage, admin, baseUrl)).resolves.toBe('MARKED');
    expect(await db.orderPrintJob.count({ where: { requestJobId: manual.jobId } })).toBe(0);
    await expect(recordPrintPage(await renderPage(), admin, baseUrl)).resolves.toBe('MARKED');
    expect(await db.orderPrintJob.count({ where: { requestJobId: manual.jobId, state: 'PRINTED' } })).toBe(1);
  });

  it('同一时刻创建的两项生产任务，完成其中一项后打印页仍可记为已打印', async () => {
    const f = await fixture(1000, 2);
    // 对调两款次序：先建的任务对应编号较大的款式，按来源索引读取与按存放次序读取得到相反次序。
    const [firstItem, secondItem] = f.order.items;
    await db.orderItem.update({ where: { id: firstItem.id }, data: { sequence: 99 } });
    await db.orderItem.update({ where: { id: secondItem.id }, data: { sequence: 1 } });
    await db.orderItem.update({ where: { id: firstItem.id }, data: { sequence: 2 } });
    await publishProductionDispatch(f.request, admin);
    const baseUrl = 'http://localhost:3000';
    const jobIds = (await db.productionJob.findMany({ where: { orderId: f.order.id }, select: { id: true } })).map((job) => job.id).sort();
    expect(jobIds).toHaveLength(2);
    await db.productionJob.updateMany({ where: { orderId: f.order.id }, data: { createdAt: new Date('2026-12-02T02:00:00.000Z') } });
    // 同一份数据分别按数据库默认方式和关闭索引扫描读取，读取方式不能影响纸面内容。
    const readOrder = (indexScan: boolean) => db.$transaction(async (tx) => {
      if (!indexScan) {
        await tx.$executeRaw`SET LOCAL enable_indexscan = off`;
        await tx.$executeRaw`SET LOCAL enable_bitmapscan = off`;
      }
      return (await getOrderForPrint(f.order.id, admin, baseUrl, tx))!;
    });
    const factoryName = (await getSetting('factory_name')).name;
    const readBoth = async () => {
      const pages = await Promise.all([true, false].map(async (indexScan) => readOrder(indexScan)));
      expect(pages.map((page) => page.productionSteps.map((step) => step.id))).toEqual([jobIds, jobIds]);
      return pages.map((page) => newPrintPageAttempt(page, factoryName));
    };
    const [before, beforeSeq] = await readBoth();
    expect(beforeSeq.contentKey).toBe(before.contentKey);
    // 逐项完成，只推进完成进度，纸面指令不变。
    for (const id of jobIds) {
      await registerProductionCompletion(completion(await db.productionJob.findUniqueOrThrow({ where: { id } })), worker);
      expect((await db.productionJob.findUniqueOrThrow({ where: { id } })).status).toBe('COMPLETED');
      expect((await readBoth()).map((page) => page.contentKey)).toEqual([before.contentKey, before.contentKey]);
    }
    await expect(recordPrintPage(beforeSeq, admin, baseUrl)).resolves.toBe('MARKED');
  });

  // 业主 2026-10-02 点打印即记已打印：批量打印文件按尝试整批记录，任一工单失败整批回滚（真实库事务）。
  it('records a batch print file atomically per attempt and rolls back the whole batch on failure', async () => {
    const baseUrl = 'http://localhost:3000';
    const factoryName = (await getSetting('factory_name')).name;
    const first = await assigned();
    const second = await assigned();
    const printed = await Promise.all([first.order.id, second.order.id].map(async (id) => {
      const order = (await getOrderForPrint(id, admin, baseUrl))!;
      return { id, key: orderPdfSnapshotKey(order, factoryName), version: order.workOrderVersion };
    }));
    printed.sort((a, b) => a.id.localeCompare(b.id));
    const ids = printed.map((order) => order.id);
    const artifactName = `${randomUUID()}.pdf`;
    await writePdfArtifact(artifactName, Buffer.from('%PDF-batch-record-test'));
    const job = await db.backgroundJob.create({ data: {
      type: BACKGROUND_JOB_TYPES.ORDER_BATCH_PDF, queue: 'HEAVY', dedupeKey: randomUUID(), status: 'SUCCEEDED',
      payload: { actorId: admin.id, baseUrl, orders: printed.map(({ id, key }) => ({ id, key })) },
      result: { completed: 2, issues: [], artifactName },
    } });
    const receipts = () => db.orderPrintJob.count({ where: { orderId: { in: ids }, state: 'PRINTED' } });

    const attemptKey = (attemptId: string, orderId: string) =>
      `batch-print:${createHash('sha256').update(`${job.id}:${attemptId}`).digest('hex').slice(0, 32)}:${orderId}`;
    // 第二张工单的尝试键已被别的工单占用：第一张记完后在第二张抛错，整批回滚。
    const failing = randomUUID();
    await db.orderPrintAttempt.create({ data: { attemptKey: attemptKey(failing, ids[1]), orderId: ids[0], workOrderVersion: 1, outcome: 'STALE', actorId: admin.id } });
    await expect(recordBatchPrint(admin.id, job.id, failing)).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    expect(await receipts()).toBe(0);
    expect(await db.orderPrintAttempt.count({ where: { attemptKey: attemptKey(failing, ids[0]) } })).toBe(0);

    // 同一尝试的两个请求同时到达（前一次断连但仍在执行时重试）：按尝试串行，后到的重放前一次的结果。
    const attempt = randomUUID();
    await expect(Promise.all([recordBatchPrint(admin.id, job.id, attempt), recordBatchPrint(admin.id, job.id, attempt)]))
      .resolves.toEqual([{ marked: 2 }, { marked: 2 }]);
    expect(await receipts()).toBe(2);
    expect(await db.orderPrintAttempt.count({ where: { attemptKey: { in: ids.map((id) => attemptKey(attempt, id)) } } })).toBe(2);
    await expect(recordBatchPrint(admin.id, job.id, attempt)).resolves.toEqual({ marked: 2 });
    expect(await receipts()).toBe(2);
    // 记录成功后响应丢失、期间工单内容又变了：同一尝试的重试仍返回原结果，不当作首次记录失败。
    await db.order.update({ where: { id: ids[1] }, data: { remark: '记录后才改的备注' } });
    await expect(recordBatchPrint(admin.id, job.id, attempt)).resolves.toEqual({ marked: 2 });
    await db.order.update({ where: { id: ids[1] }, data: { remark: null } });
    // 同一文件之后再打开是新的尝试，会记录期间新建的补打任务；原尝试的重试不会。
    const reprint = await createNextOrderPrintRequest({ orderId: ids[0], workOrderVersion: printed[0].version, reason: '补打一份', idempotencyKey: randomUUID() }, admin);
    await expect(recordBatchPrint(admin.id, job.id, attempt)).resolves.toEqual({ marked: 2 });
    expect(await db.orderPrintJob.count({ where: { requestJobId: reprint.jobId } })).toBe(0);
    await expect(recordBatchPrint(admin.id, job.id, randomUUID())).resolves.toEqual({ marked: 1 });
    expect(await db.orderPrintJob.count({ where: { requestJobId: reprint.jobId, state: 'PRINTED' } })).toBe(1);

    // 另一个打印任务沿用同一尝试标识：尝试键绑定任务，查的是另一组键，不重放旧任务的结果。
    const otherJob = await db.backgroundJob.create({ data: {
      type: BACKGROUND_JOB_TYPES.ORDER_BATCH_PDF, queue: 'HEAVY', dedupeKey: randomUUID(), status: 'SUCCEEDED',
      payload: { actorId: admin.id, baseUrl, orders: printed.map(({ id, key }) => ({ id, key })) },
      result: { completed: 2, issues: [], artifactName },
    } });
    await expect(recordBatchPrint(admin.id, otherJob.id, attempt)).resolves.toEqual({ marked: 0 });
    const otherKey = (orderId: string) => `batch-print:${createHash('sha256').update(`${otherJob.id}:${attempt}`).digest('hex').slice(0, 32)}:${orderId}`;
    expect(await db.orderPrintAttempt.count({ where: { attemptKey: { in: ids.map(otherKey) }, outcome: 'ALREADY_PRINTED' } })).toBe(2);

    // 前一次请求还没提交时到达的重试（确定性复现）：外部连接先按尝试加锁；本请求锁前查账本为空、
    // 文件探测也因过期失败，然后在锁上等待；外部连接写入「前一次」的账本、改工单内容并提交。本请求
    // 拿到锁后必须重放原结果，不能按探测结果或首次核对报错。
    const waiting = randomUUID();
    const waitingAttempt = createHash('sha256').update(`${job.id}:${waiting}`).digest('hex').slice(0, 32);
    const holder = new Client({ connectionString: process.env.DATABASE_URL });
    await holder.connect();
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`batch-print-attempt:${waitingAttempt}`]);
      const holderPid = (await holder.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0].pid;
      const expired = new Date(Date.now() - 2 * 60 * 60_000);
      await utimes(join(process.env.PDF_ARTIFACT_DIR || join(tmpdir(), 'print-shop-erp-pdf-artifacts'), artifactName), expired, expired);
      const pending = recordBatchPrint(admin.id, job.id, waiting);
      // 只等「被本 holder 挡住」的连接，不受其他用例的锁等待干扰。
      await expect.poll(async () => (await holder.query<{ n: number }>(
        'SELECT count(*)::int AS n FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))', [holderPid],
      )).rows[0].n, { timeout: 15_000 }).toBeGreaterThan(0);
      for (const id of ids) {
        await holder.query(
          `INSERT INTO "OrderPrintAttempt" (id, "attemptKey", "orderId", "workOrderVersion", outcome, "actorId") VALUES ($1, $2, $3, 1, 'ALREADY_PRINTED', $4)`,
          [randomUUID(), `batch-print:${waitingAttempt}:${id}`, id, admin.id],
        );
      }
      await holder.query(`UPDATE "Order" SET remark = '等待期间改的备注' WHERE id = $1`, [ids[1]]);
      await holder.query('COMMIT');
      await expect(pending).resolves.toEqual({ marked: 0 });
    } finally {
      await holder.end();
      await db.order.update({ where: { id: ids[1] }, data: { remark: null } });
    }
  });

  it('approves a quantity while held and reconciles completion only on resume', async () => {
    worker = await newWorker();
    const f = await assigned();
    await registerProductionCompletion({ ...completion(f.job, '990'), reason: '真实产量' }, worker);
    await holdFactoryOrder({ orderId: f.order.id, reasonCode: 'DESIGN_ERROR', reasonNote: '核对生产', affectedFigs: [], idempotencyKey: randomUUID() }, admin);
    const pending = await db.productionJob.findUniqueOrThrow({ where: { id: f.job.id } });
    await registerProductionCompletion({ ...completion(pending, '990'), mode: 'APPROVE', reason: '实际核定' }, admin);
    expect((await db.order.findUniqueOrThrow({ where: { id: f.order.id } })).status).toBe('ON_HOLD');
    const result = await resumeFactoryOrder({ orderId: f.order.id, holdDecisionId: await latestHoldId(f.order.id), recoveryEvidence: { production: '数量已核实' }, idempotencyKey: randomUUID() }, admin);
    expect(result.status).toBe('PACKING');
    expect((await db.productionWage.findFirstOrThrow({ where: { jobId: f.job.id } })).amount?.toString()).toBe('198');
  });

  it.each(['WITHDRAW', 'DENY'] as const)('backfills during pending cancellation and completes once after %s', async mode => {
    worker = await newWorker();
    const f = await assigned();
    const order = await db.order.findUniqueOrThrow({ where: { id: f.order.id } });
    const sales = { id: order.submitterId, role: 'SALES' as const };
    const request = await createOrderChangeRequest({ orderId: order.id, expectedRevision: order.revision, expectedWorkOrderVersion: order.workOrderVersion, type: 'CANCEL', reason: '先核实生产', items: [] }, sales);
    await expect(registerProductionCompletion(completion(f.job), worker)).rejects.toThrow('待审批');
    await registerProductionCompletion({ ...completion(f.job), mode: 'BACKFILL', workDate: todayShanghai(), reason: '已做忘记扫码' }, admin);
    expect((await db.order.findUniqueOrThrow({ where: { id: order.id } })).status).toBe('RELEASED');
    expect(vi.mocked(dispatchNotification).mock.calls.filter(([event, payload]) => event === 'ORDER_COMPLETED' && 'orderId' in payload && payload.orderId === order.id)).toHaveLength(0);
    if (mode === 'WITHDRAW') await withdrawOrderChangeRequest({ requestId: request.id }, sales);
    else await reviewOrderChangeRequest({ requestId: request.id, decision: 'DENY', reviewRemark: '已完成，继续交付', pendingChargeResolutions: [] }, admin);
    expect((await db.order.findUniqueOrThrow({ where: { id: order.id } })).status).toBe('PACKING');
    expect(vi.mocked(dispatchNotification).mock.calls.filter(([event, payload]) => event === 'ORDER_COMPLETED' && 'orderId' in payload && payload.orderId === order.id)).toHaveLength(1);
  });

  it('requires production evidence before cancelling and invalidates a preview after a changed verification', async () => {
    worker = await newWorker();
    const f = await assigned();
    const order = await db.order.findUniqueOrThrow({ where: { id: f.order.id } });
    const sales = { id: order.submitterId, role: 'SALES' as const };
    const request = await createOrderChangeRequest({ orderId: order.id, expectedRevision: order.revision, expectedWorkOrderVersion: order.workOrderVersion, type: 'CANCEL', reason: '尚未生产取消', items: [] }, sales);
    await expect(previewOrderCancellationSettlement({ requestId: request.id, producedQty: 0 }, admin)).rejects.toThrow('是否已生产');
    await reviewProductionFact({ jobId: f.job.id, jobRevision: f.job.revision, reviewRevision: -1, mode: 'UNPRODUCED', reason: '师傅确认尚未开工', notActuallyProduced: true }, admin);
    const preview = await previewOrderCancellationSettlement({ requestId: request.id, producedQty: 0 }, admin);
    const fact = await db.productionFactReview.findUniqueOrThrow({ where: { jobId: f.job.id } });
    await reviewProductionFact({ jobId: f.job.id, jobRevision: f.job.revision, reviewRevision: fact.revision, mode: 'UNPRODUCED', reason: '再次核对，未开工', notActuallyProduced: true }, admin);
    const approve = { requestId: request.id, decision: 'APPROVE' as const, reviewRemark: '管理员已核实生产', producedQty: 0, expectedPriceRevision: preview.priceRevision, expectedQuoteToken: preview.quoteToken, expectedProductionFactsToken: preview.productionFactsToken, pendingChargeResolutions: [] };
    await expect(reviewOrderChangeRequest(approve, admin)).rejects.toThrow('重新预览');
    const latest = await previewOrderCancellationSettlement({ requestId: request.id, producedQty: 0 }, admin);
    await reviewOrderChangeRequest({ ...approve, expectedProductionFactsToken: latest.productionFactsToken }, admin);
    expect((await db.order.findUniqueOrThrow({ where: { id: order.id } })).status).toBe('CANCELLED');
    expect((await db.productionJob.findUniqueOrThrow({ where: { id: f.job.id } })).status).toBe('CANCELLED');
    expect(await db.productionWage.count({ where: { jobId: f.job.id } })).toBe(0);
  });

  it('shows pending quantity even when that worker has no wage row', async () => {
    worker = await newWorker();
    const f = await assigned();
    await registerProductionCompletion({ ...completion(f.job, '990'), reason: '真实产量待核定' }, worker);
    const day = await getPieceworkSettlementDay({ workDate: todayShanghai(), reporterId: worker.id });
    expect(day.candidates).toHaveLength(1);
    expect(day.candidates[0].obligations).toEqual([expect.objectContaining({ id: f.job.id, orderId: f.order.id, status: 'REQUESTED' })]);
    expect(day.candidates[0].reportCount).toBe(0);
  });

  it('creates a real assigned rework through its public command, then records and ships it', async () => {
    worker = await newWorker();
    const f = await assigned(); await registerProductionCompletion(completion(f.job), worker);
    // Prepare a shipped source; the tested entry is real createReworkOrder (not manual materialization).
    await db.order.update({ where: { id: f.order.id }, data: { status: 'SHIPPED', shippedAt: new Date(), receiverName: '测试收件人', receiverPhone: '13800138000', receiverAddress: '广东省佛山市测试地址' } });
    const request = { idempotencyKey: randomUUID(), sourceOrderId: f.order.id, cause: 'QUALITY' as const, reason: '真实重做回归', items: [{ sourceOrderItemId: f.order.items[0].id, quantity: 200, craftIds: f.order.items[0].crafts }] };
    const [redo, replay] = await Promise.all([createReworkOrder(request, admin), createReworkOrder(request, admin)]);
    expect(replay).toEqual(redo);
    expect(await db.order.count({ where: { sourceOrderId: f.order.id, kind: 'REWORK' } })).toBe(1);
    await expect(createReworkOrder({ ...request, reason: '另一份申请' }, admin)).rejects.toThrow('提交内容有变化');
    const order = await db.order.findUniqueOrThrow({ where: { id: redo.id }, include: { shipments: true } });
    expect(order.status).toBe('RELEASED'); expect(order.simpleProduction).toBe(true);
    const job = await db.productionJob.findFirstOrThrow({ where: { orderId: redo.id } });
    expect(job.workerId).toBe(worker.id); expect(job.manualPricing).toBe(true);
    expect(await db.orderPrintJob.count({ where: { orderId: redo.id } })).toBe(1);
    await registerProductionCompletion(completion(job, '200'), worker);
    expect((await db.order.findUniqueOrThrow({ where: { id: redo.id } })).status).toBe('PACKING');
    const ready = await db.order.findUniqueOrThrow({ where: { id: redo.id } });
    await registerShipment({ orderId: redo.id, shipmentId: order.shipments[0].id, expectedVersion: order.shipments[0].registrationVersion, expectedRevision: ready.revision, expectedEditVersion: ready.editVersion, expectedWorkOrderVersion: ready.workOrderVersion, expectedPriceRevision: ready.priceRevision, idempotencyKey: randomUUID(), trackingNo: 'TESTREWORK123', carrierCode: 'ZTO', carrierName: '', confirm: true }, admin);
    expect((await db.order.findUniqueOrThrow({ where: { id: redo.id } })).status).toBe('SETTLED');
    expect((await db.orderShipment.findUniqueOrThrow({ where: { id: order.shipments[0].id } })).status).toBe('SHIPPED');
    expect((await db.productionWage.findFirstOrThrow({ where: { jobId: f.job.id } })).amount?.toString()).toBe('200');
  });

  // 业主 2026-12-04 规则 3：免费重做单发货前管理员可直接取消，已产生的提成保留。
  async function releasedRework() {
    worker = await newWorker();
    const f = await assigned(); await registerProductionCompletion(completion(f.job), worker);
    await db.order.update({ where: { id: f.order.id }, data: { status: 'SHIPPED', shippedAt: new Date(), receiverName: '测试收件人', receiverPhone: '13800138000', receiverAddress: '广东省佛山市测试地址' } });
    const redo = await createReworkOrder({ idempotencyKey: randomUUID(), sourceOrderId: f.order.id, cause: 'QUALITY', reason: '重做取消回归', items: [{ sourceOrderItemId: f.order.items[0].id, quantity: 200, craftIds: f.order.items[0].crafts }] }, admin);
    const job = await db.productionJob.findFirstOrThrow({ where: { orderId: redo.id } });
    return { source: f, redoId: redo.id, job };
  }
  async function reworkCancelInput(orderId: string, reason = '客户撤回重做') {
    const order = await db.order.findUniqueOrThrow({ where: { id: orderId } });
    const preview = await getReworkCancellationPreview(orderId);
    return { orderId, reason, expectedRevision: order.revision, expectedEditVersion: order.editVersion, expectedWorkOrderVersion: order.workOrderVersion,
      expectedProductionFactsToken: preview.productionFactsToken, requestKey: randomUUID() };
  }

  it('cancels a released rework after verifying its pending job unproduced', async () => {
    const { redoId, job } = await releasedRework();
    const blocked = await getReworkCancellationPreview(redoId);
    expect(blocked.blockedReason).toContain('核实');
    expect(blocked.unverifiedJobs).toEqual([expect.objectContaining({ id: job.id })]);
    const early = await reworkCancelInput(redoId);
    const before = await db.order.findUniqueOrThrow({ where: { id: redoId } });
    await expect(cancelReworkOrder(early, admin)).rejects.toThrow('是否已生产');
    expect((await db.order.findUniqueOrThrow({ where: { id: redoId } })).revision).toBe(before.revision);
    await reviewProductionFact({ jobId: job.id, jobRevision: job.revision, reviewRevision: -1, mode: 'UNPRODUCED', reason: '师傅确认尚未开工', notActuallyProduced: true }, admin);
    const input = await reworkCancelInput(redoId);
    expect((await getReworkCancellationPreview(redoId)).blockedReason).toBeNull();
    await expect(cancelReworkOrder(input, admin)).resolves.toMatchObject({ status: 'CANCELLED', idempotentReplay: false });
    const cancelled = await db.order.findUniqueOrThrow({ where: { id: redoId } });
    expect(cancelled).toMatchObject({ status: 'CANCELLED', settlementContractVersion: 2 });
    expect(cancelled.settledFee?.toFixed(2)).toBe('0.00');
    expect((await db.productionJob.findUniqueOrThrow({ where: { id: job.id } })).status).toBe('CANCELLED');
    expect(await db.orderLog.count({ where: { orderId: redoId, action: 'REWORK_CANCELLED' } })).toBe(1);
    await expect(cancelReworkOrder(input, admin)).resolves.toMatchObject({ idempotentReplay: true });
    await expect(cancelReworkOrder({ ...input, requestKey: randomUUID() }, admin)).rejects.toThrow('重做单已取消');
    expect(await db.orderLog.count({ where: { orderId: redoId, action: 'REWORK_CANCELLED' } })).toBe(1);
  });

  it('cancels a packing rework and keeps its registered and allocated wage', async () => {
    const { redoId, job } = await releasedRework();
    await registerProductionCompletion(completion(job, '200'), worker);
    expect((await db.order.findUniqueOrThrow({ where: { id: redoId } })).status).toBe('PACKING');
    const wageRow = await db.productionWage.findFirstOrThrow({ where: { jobId: job.id } });
    await allocateProductionWages({ jobId: job.id, requestKey: randomUUID(), reason: '重做提成补录', allocations: [{ workerId: worker.id, amount: '12.50', expectedRevision: wageRow.revision }] }, admin);
    const wage = await db.productionWage.findFirstOrThrow({ where: { jobId: job.id } });
    await cancelReworkOrder(await reworkCancelInput(redoId), admin);
    expect((await db.order.findUniqueOrThrow({ where: { id: redoId } })).status).toBe('CANCELLED');
    expect(await db.productionWage.findUniqueOrThrow({ where: { id: wage.id } })).toEqual(wage);
    expect((await db.productionJob.findUniqueOrThrow({ where: { id: job.id } })).status).toBe('COMPLETED');
    const log = await db.orderLog.findFirstOrThrow({ where: { orderId: redoId, action: 'REWORK_CANCELLED' } });
    expect(log.changedFields).toMatchObject({ retainedProductionWages: 1, status: { before: 'PACKING', after: 'CANCELLED' } });
    // 取消后未结算的提成仍可调整
    await allocateProductionWages({ jobId: job.id, requestKey: randomUUID(), reason: '取消后核对提成', allocations: [{ workerId: worker.id, amount: '10.00', expectedRevision: wage.revision }] }, admin);
    expect((await db.productionWage.findUniqueOrThrow({ where: { id: wage.id } })).amount?.toFixed(2)).toBe('10.00');
  });

  // 规则 3 × 规则 4：只存在于待补发里的协作提成同样计入保留提成，取消后待补发原样保留。
  it('counts and keeps settled-day wage supplements when cancelling a completed rework', async () => {
    const { redoId, job } = await releasedRework();
    await registerProductionCompletion(completion(job, '200'), worker);
    collaborator = await newWorker();
    await db.attendance.create({ data: { workerId: collaborator.id, date: new Date(`${todayShanghai()}T00:00:00Z`), createdById: admin.id, roleSnapshot: 'WORKER', workerTypeSnapshot: 'MACHINE', workUnits: 1 } });
    await lockPieceworkSettlement({ reporterId: collaborator.id, workDate: todayShanghai(), actor: admin, now: new Date(Date.now() + 86400000) });
    const own = await db.productionWage.findFirstOrThrow({ where: { jobId: job.id } });
    await allocateProductionWages({ jobId: job.id, requestKey: randomUUID(), reason: '核实协作师傅参与重做', allocations: [
      { workerId: worker.id, amount: '12.50', expectedRevision: own.revision },
      { workerId: collaborator.id, amount: '15.00', expectedRevision: -1, expectedSettledAmount: '0' }] }, admin);
    const supplement = await db.productionWageSupplement.findFirstOrThrow({ where: { jobId: job.id } });
    expect((await getReworkCancellationPreview(redoId)).retainedWages).toBe(2);
    await cancelReworkOrder(await reworkCancelInput(redoId), admin);
    expect((await db.order.findUniqueOrThrow({ where: { id: redoId } })).status).toBe('CANCELLED');
    expect(await db.productionWageSupplement.findUniqueOrThrow({ where: { id: supplement.id } })).toEqual(supplement);
    expect((await db.productionJob.findUniqueOrThrow({ where: { id: job.id } })).status).toBe('COMPLETED');
    const log = await db.orderLog.findFirstOrThrow({ where: { orderId: redoId, action: 'REWORK_CANCELLED' } });
    expect(log.changedFields).toMatchObject({ retainedProductionWages: 2, retainedWageSupplements: 1 });
    expect((await listProductionWageObligations(db, { workerId: collaborator.id })).filter(item => item.kind === 'SUPPLEMENT')).toHaveLength(1);
  });

  it('refuses stale facts, shipped addresses and normal orders without side effects', async () => {
    const { redoId, job, source } = await releasedRework();
    await reviewProductionFact({ jobId: job.id, jobRevision: job.revision, reviewRevision: -1, mode: 'UNPRODUCED', reason: '未开工', notActuallyProduced: true }, admin);
    const stale = await reworkCancelInput(redoId);
    const fact = await db.productionFactReview.findUniqueOrThrow({ where: { jobId: job.id } });
    await reviewProductionFact({ jobId: job.id, jobRevision: job.revision, reviewRevision: fact.revision, mode: 'UNPRODUCED', reason: '再次核对未开工', notActuallyProduced: true }, admin);
    await expect(cancelReworkOrder(stale, admin)).rejects.toThrow('生产核对记录已变化');
    expect((await db.order.findUniqueOrThrow({ where: { id: redoId } })).status).toBe('RELEASED');
    // 普通工单走取消申请
    const normal = await assigned();
    const order = await db.order.findUniqueOrThrow({ where: { id: normal.order.id } });
    await expect(cancelReworkOrder({ orderId: order.id, reason: '误点', expectedRevision: order.revision, expectedEditVersion: order.editVersion, expectedWorkOrderVersion: order.workOrderVersion, requestKey: randomUUID() }, admin))
      .rejects.toThrow('只有免费重做单');
    // 非管理员
    await expect(cancelReworkOrder(await reworkCancelInput(redoId), { id: source.order.submitterId, role: 'SALES' })).rejects.toThrow('只有管理员');
    expect(await db.orderLog.count({ where: { orderId: redoId, action: 'REWORK_CANCELLED' } })).toBe(0);
  });

  it('refuses to cancel a rework once an address has shipped', async () => {
    const { redoId, job } = await releasedRework();
    await registerProductionCompletion(completion(job, '200'), worker);
    const ready = await db.order.findUniqueOrThrow({ where: { id: redoId }, include: { shipments: true } });
    await registerShipment({ orderId: redoId, shipmentId: ready.shipments[0].id, expectedVersion: ready.shipments[0].registrationVersion, expectedRevision: ready.revision, expectedEditVersion: ready.editVersion, expectedWorkOrderVersion: ready.workOrderVersion, expectedPriceRevision: ready.priceRevision, idempotencyKey: randomUUID(), trackingNo: 'TESTREWORKCANCEL', carrierCode: 'ZTO', carrierName: '', confirm: true }, admin);
    const shipped = await db.order.findUniqueOrThrow({ where: { id: redoId } });
    await expect(cancelReworkOrder(await reworkCancelInput(redoId), admin)).rejects.toThrow(/不能取消/);
    expect(await db.order.findUniqueOrThrow({ where: { id: redoId } })).toEqual(shipped);
  });

  it('serializes rework cancellation with worker completion and with a second cancel', async () => {
    const { redoId, job } = await releasedRework();
    await reviewProductionFact({ jobId: job.id, jobRevision: job.revision, reviewRevision: -1, mode: 'UNPRODUCED', reason: '未开工', notActuallyProduced: true }, admin);
    const fresh = await db.productionJob.findUniqueOrThrow({ where: { id: job.id } });
    const input = await reworkCancelInput(redoId);
    const [cancel, register] = await Promise.allSettled([cancelReworkOrder(input, admin), registerProductionCompletion(completion(fresh, '200'), worker)]);
    if (cancel.status === 'fulfilled') {
      expect(register.status).toBe('rejected');
      expect(await db.productionWage.count({ where: { jobId: job.id } })).toBe(0);
    } else {
      expect(register.status).toBe('fulfilled');
      // 师傅登记先完成会同时推进工单修订号与生产核对凭证，任一过期校验都应拒绝。
      expect(String(cancel.reason)).toMatch(/已更新|已变化/);
      expect((await db.order.findUniqueOrThrow({ where: { id: redoId } })).status).toBe('PACKING');
      await cancelReworkOrder(await reworkCancelInput(redoId), admin);
    }
    expect((await db.order.findUniqueOrThrow({ where: { id: redoId } })).status).toBe('CANCELLED');
    const second = await releasedRework();
    await reviewProductionFact({ jobId: second.job.id, jobRevision: second.job.revision, reviewRevision: -1, mode: 'UNPRODUCED', reason: '未开工', notActuallyProduced: true }, admin);
    const a = await reworkCancelInput(second.redoId);
    const results = await Promise.allSettled([cancelReworkOrder(a, admin), cancelReworkOrder({ ...a, requestKey: randomUUID() }, admin)]);
    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    expect(await db.orderLog.count({ where: { orderId: second.redoId, action: 'REWORK_CANCELLED' } })).toBe(1);
  });

  it('revises a real rework using its own production without inheriting the source a second time', async () => {
    worker = await newWorker();
    const source = await assigned();
    await registerProductionCompletion(completion(source.job), worker);
    await db.order.update({ where: { id: source.order.id }, data: { status: 'SHIPPED', shippedAt: new Date(), receiverName: '测试收件人', receiverPhone: '13800138000', receiverAddress: '广东省佛山市测试地址' } });
    const redo = await createReworkOrder({ idempotencyKey: randomUUID(), sourceOrderId: source.order.id, cause: 'QUALITY', reason: '重做自身改版回归', items: [{ sourceOrderItemId: source.order.items[0].id, quantity: 200, craftIds: source.order.items[0].crafts }] }, admin);
    const item = await db.orderItem.findFirstOrThrow({ where: { orderId: redo.id } });
    const first = await db.productionJob.findFirstOrThrow({ where: { orderId: redo.id } });
    await registerProductionCompletion(completion(first, '200'), worker);
    for (const [version, quantity] of [[2, 200], [3, 300]] as const) {
      await db.$transaction(async tx => {
        await tx.orderItem.update({ where: { id: item.id }, data: { name: '重做款修改', quantity } });
        await tx.orderPackagingGroup.updateMany({ where: { orderId: redo.id }, data: { actualBagCount: quantity } });
        await tx.order.update({ where: { id: redo.id }, data: { workOrderVersion: version } });
        await activateProductionOperationsInTx(tx, redo.id, admin, undefined, { targetStatus: 'PACKING', allowVersionRematerialization: true });
        await activateProductionOperationsInTx(tx, redo.id, admin, undefined, { targetStatus: version === 2 ? 'PACKING' : 'RELEASED', allowVersionRematerialization: true });
      });
      const jobs = await db.productionJob.findMany({ where: { orderId: redo.id, workOrderVersion: version } });
      expect(jobs).toHaveLength(1);
      expect(jobs[0].workerId).toBe(worker.id);
      expect(jobs[0].manualPricing).toBe(true);
      expect(jobs[0].status).toBe(version === 2 ? 'CARRIED' : 'PENDING');
      expect(jobs[0].plannedQty.toString()).toBe(version === 2 ? '0' : '100');
    }
    expect(await db.productionWage.count({ where: { job: { orderId: redo.id } } })).toBe(1);
    expect((await db.productionWage.findFirstOrThrow({ where: { jobId: source.job.id } })).amount?.toString()).toBe('200');
    expect((await db.order.findUniqueOrThrow({ where: { id: source.order.id } })).status).toBe('SHIPPED');
  });

  // 业主 2026-12-04 规则 4：日结锁定后补登协作提成，原账不变、按保底差额补发、据证关闭。
  it('records a settled-day collaborator supplement, consumes the frozen floor and closes it once with evidence', async () => {
    worker = await newWorker(); collaborator = await newWorker();
    const f = await assigned(); await registerProductionCompletion(completion(f.job), worker);
    await db.attendance.create({ data: { workerId: collaborator.id, date: new Date(`${todayShanghai()}T00:00:00Z`), createdById: admin.id, roleSnapshot: 'WORKER', workerTypeSnapshot: 'MACHINE', workUnits: 1 } });
    const day = await lockPieceworkSettlement({ reporterId: collaborator.id, workDate: todayShanghai(), actor: admin, now: new Date(Date.now() + 86400000) });
    const frozen = await db.pieceworkSettlement.findUniqueOrThrow({ where: { id: day.id } });
    expect(frozen.payableAmount.toFixed(2)).toBe('100.00');
    const ownerWage = async () => db.productionWage.findFirstOrThrow({ where: { jobId: f.job.id, workerId: worker.id } });
    const allocate = async (amount: string, expectedSettledAmount: string) => {
      const own = await ownerWage();
      return allocateProductionWages({ jobId: f.job.id, requestKey: randomUUID(), reason: '核实协作师傅当天参与', allocations: [
        { workerId: worker.id, amount: own.amount!.toFixed(2), expectedRevision: own.revision },
        { workerId: collaborator.id, amount, expectedRevision: -1, expectedSettledAmount }] }, admin);
    };
    await allocate('20', '0');
    await allocate('130', '20.00');
    const rows = await db.productionWageSupplement.findMany({ where: { jobId: f.job.id }, orderBy: { createdAt: 'asc' } });
    expect(rows.map(row => [row.commissionAmount.toFixed(2), row.expectedAmount?.toFixed(2)])).toEqual([['20.00', '0.00'], ['110.00', '30.00']]);
    expect(await db.productionWage.count({ where: { jobId: f.job.id, workerId: collaborator.id } })).toBe(0);
    expect(await db.pieceworkSettlement.findUniqueOrThrow({ where: { id: day.id } })).toEqual(frozen);
    const obligations = await listProductionWageObligations(db, { workerId: collaborator.id });
    expect(obligations.filter(item => item.kind === 'SUPPLEMENT')).toHaveLength(2);
    expect(obligations[0]).toMatchObject({ jobId: f.job.id, status: 'WAGES_DUE', orderId: f.order.id });
    // 数据库兜底：补发只追加、不可改金额或删除；有补发的登记不能撤回。
    await expect(db.$executeRaw`DELETE FROM "ProductionWageSupplement" WHERE id = ${rows[0].id}`).rejects.toThrow();
    await expect(db.$executeRaw`UPDATE "ProductionWageSupplement" SET "expectedAmount" = 1 WHERE id = ${rows[0].id}`).rejects.toThrow();
    await expect(db.$executeRaw`UPDATE "ProductionJob" SET status = 'PENDING', revision = revision + 1, "completedQty" = NULL, "completedAt" = NULL, "workDate" = NULL WHERE id = ${f.job.id}`).rejects.toThrow();
    const completed = await db.productionJob.findUniqueOrThrow({ where: { id: f.job.id } });
    await expect(correctProductionRegistration({ jobId: completed.id, revision: completed.revision, requestKey: randomUUID(), reason: '不能撤回', notActuallyProduced: true }, admin)).rejects.toThrow('待补发');
    await expect(db.productionWage.create({ data: { jobId: f.job.id, workerId: collaborator.id, workDate: completed.workDate!, amount: '1', snapshot: {} } })).rejects.toThrow();
    const close = { supplementId: rows[0].id, revision: rows[0].revision, reason: '已线下补付现金，有签收单' };
    const results = await Promise.allSettled([closeProductionWageSupplement(close, admin), closeProductionWageSupplement(close, admin)]);
    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    expect(await db.productionWageSupplement.findUniqueOrThrow({ where: { id: rows[0].id } })).toMatchObject({ status: 'DISMISSED', revision: 1, resolvedById: admin.id });
    expect((await listProductionWageObligations(db, { workerId: collaborator.id })).filter(item => item.kind === 'SUPPLEMENT')).toHaveLength(1);
  });

  // 业主 2026-12-04 规则 4 选项 A：锁定日生产师傅本人上调提成同样记待补发，原结算与原工资行不动，先抵扣当日保底。
  it('records a settled-day owner raise as a supplement without touching the frozen wage or settlement', async () => {
    worker = await newWorker();
    // 小单：原提成低于 100 元保底，才能验证上调先抵扣保底。
    const small = await fixture(200); await publishProductionDispatch(small.request, admin);
    const f = { ...small, job: await db.productionJob.findFirstOrThrow({ where: { orderId: small.order.id } }) };
    await registerProductionCompletion(completion(f.job, '200'), worker);
    const day = await lockPieceworkSettlement({ reporterId: worker.id, workDate: todayShanghai(), actor: admin, now: new Date(Date.now() + 86400000) });
    const frozen = await db.pieceworkSettlement.findUniqueOrThrow({ where: { id: day.id } });
    const settledWage = await db.productionWage.findFirstOrThrow({ where: { jobId: f.job.id, workerId: worker.id } });
    expect(settledWage.settlementId).toBe(day.id);
    const base = settledWage.amount!.toFixed(2);
    const allocate = (amount: string, expectedSettledAmount: string | null) => allocateProductionWages({ jobId: f.job.id, requestKey: randomUUID(), reason: '核实本人当天实际产量',
      allocations: [{ workerId: worker.id, amount, expectedRevision: settledWage.revision, expectedSettledAmount }] }, admin);
    await expect(allocate((Number(base) + 10).toFixed(2), null)).rejects.toThrow('刷新');
    await expect(allocate('0.00', base)).rejects.toThrow('只能增加');
    const target1 = (Number(base) + 20).toFixed(2); const target2 = (Number(base) + 150).toFixed(2);
    await allocate(target1, base);
    await allocate(target2, target1);
    const rows = await db.productionWageSupplement.findMany({ where: { jobId: f.job.id }, orderBy: { createdAt: 'asc' } });
    expect(rows.map(row => [row.workerId, row.previousAmount.toFixed(2), row.commissionAmount.toFixed(2), row.settlementId, row.status]))
      .toEqual([[worker.id, base, '20.00', day.id, 'DUE'], [worker.id, target1, '130.00', day.id, 'DUE']]);
    // 当天有 100 元保底且原提成低于保底：第一笔 +20 全被保底抵扣，第二笔只补超出 100 元的部分。
    expect((frozen.snapshot as { dailyMinimum?: { applies?: boolean } }).dailyMinimum?.applies).toBe(true);
    expect(frozen.payableAmount.toFixed(2)).toBe('100.00');
    expect(new Decimal(target1).lte(100)).toBe(true);
    expect(rows.map(row => row.expectedAmount?.toFixed(2))).toEqual(['0.00', new Decimal(target2).minus(100).toFixed(2)]);
    expect(await db.pieceworkSettlement.findUniqueOrThrow({ where: { id: day.id } })).toEqual(frozen);
    expect(await db.productionWage.findUniqueOrThrow({ where: { id: settledWage.id } })).toEqual(settledWage);
    expect((await listProductionWageObligations(db, { workerId: worker.id })).filter(item => item.kind === 'SUPPLEMENT' && item.jobId === f.job.id)).toHaveLength(2);
    await expect(allocate(target1, target2)).rejects.toThrow('只能增加');
  });

  it('records settled-day production separately from the frozen wage and protects correction without wage rows', async () => {
    worker = await newWorker();
    const paid = await assigned(); const forgotten = await assigned();
    await registerProductionCompletion(completion(paid.job), worker);
    const receipt = await lockPieceworkSettlement({ reporterId: worker.id, workDate: todayShanghai(), actor: admin, now: new Date(Date.now() + 86400000) });
    const before = await db.pieceworkSettlement.findUniqueOrThrow({ where: { id: receipt.id } });
    const backfill = { ...completion(forgotten.job), mode: 'BACKFILL' as const, workDate: todayShanghai(), reason: '核实原日已做，工资漏登记' };
    await expect(registerProductionCompletion(backfill, admin)).rejects.toThrow('原生产日工资已结算');
    await registerProductionCompletion({ ...backfill, confirmedSettledDay: true }, admin);
    await registerProductionCompletion({ ...backfill, confirmedSettledDay: true }, admin);
    const completed = await db.productionJob.findUniqueOrThrow({ where: { id: forgotten.job.id } });
    expect(completed.status).toBe('COMPLETED'); expect(completed.workerId).toBe(worker.id);
    expect((await db.order.findUniqueOrThrow({ where: { id: forgotten.order.id } })).status).toBe('PACKING');
    expect(await db.productionWage.count({ where: { jobId: forgotten.job.id } })).toBe(0);
    const obligation = await db.productionFactReview.findUniqueOrThrow({ where: { jobId: completed.id } });
    expect(obligation.status).toBe('WAGES_DUE');
    await db.order.update({ where: { id: forgotten.order.id }, data: { submittedAt: new Date(), settledFee: '100' } });
    await db.orderCostEntry.create({ data: { orderId: forgotten.order.id, idempotencyKey: randomUUID(), category: 'MATERIAL', description: '成本完整性回归', amount: '10', createdById: admin.id } });
    const costFilters = parseAnalyticsFilters({ view: 'costs', q: forgotten.order.orderNo });
    const pendingCosts = await getAnalyticsReport(admin, costFilters);
    expect(pendingCosts.total).toBe(1);
    // 负责人补登提成（冻结在核对凭证里，没有工资行）与材料同样计入成本，工资义务未关闭时差额仍待核。
    const lateOwnerCommission = (obligation.evidence as { lateCommissionAmount: string }).lateCommissionAmount;
    expect(pendingCosts.metrics[1].value).toBe(new Decimal(10).plus(lateOwnerCommission).toFixed(2));
    expect(pendingCosts.metrics[2].value).toBeNull();
    expect(pendingCosts.details.rows[0][9].value).toBe('有金额待核');
    expect(await db.pieceworkSettlement.findUniqueOrThrow({ where: { id: receipt.id } })).toEqual(before);
    await expect(correctProductionRegistration({ jobId: completed.id, revision: completed.revision, requestKey: randomUUID(), reason: '不能绕过原日', notActuallyProduced: true }, admin)).rejects.toThrow('已结算');
    const ownerBaseline = (obligation.evidence as { lateCommissionAmount: string }).lateCommissionAmount;
    await expect(allocateProductionWages({ jobId: completed.id, requestKey: randomUUID(), reason: '不能改原日工资', allocations: [{ workerId: worker.id, amount: '200', expectedRevision: -1 }] }, admin)).rejects.toThrow('刷新');
    // 业主 2026-12-04 规则 4：负责人上调须核对补登提成基线（本人上调另见 owner raise 用例），协作者另记待补发。
    await expect(allocateProductionWages({ jobId: completed.id, requestKey: randomUUID(), reason: '不能改原日工资', allocations: [{ workerId: worker.id, amount: (Number(ownerBaseline) + 1).toFixed(2), expectedRevision: -1, expectedSettledAmount: (Number(ownerBaseline) + 0.5).toFixed(2) }] }, admin)).rejects.toThrow('刷新');
    collaborator = await newWorker();
    await db.attendance.create({ data: { workerId: collaborator.id, date: new Date(`${todayShanghai()}T00:00:00Z`), createdById: admin.id, roleSnapshot: 'WORKER', workerTypeSnapshot: 'MACHINE', workUnits: 1 } });
    const collaboratorDay = await lockPieceworkSettlement({ reporterId: collaborator.id, workDate: todayShanghai(), actor: admin, now: new Date(Date.now() + 86400000) });
    await allocateProductionWages({ jobId: completed.id, requestKey: randomUUID(), reason: '补登协作提成', allocations: [
      { workerId: worker.id, amount: ownerBaseline, expectedRevision: -1, expectedSettledAmount: ownerBaseline },
      { workerId: collaborator.id, amount: '20', expectedRevision: -1, expectedSettledAmount: '0' }] }, admin);
    expect(await db.productionWage.count({ where: { jobId: completed.id } })).toBe(0);
    expect(await db.productionWageSupplement.findFirstOrThrow({ where: { jobId: completed.id } })).toMatchObject({ workerId: collaborator.id, settlementId: collaboratorDay.id });
    await expect(db.productionJob.update({ where: { id: completed.id }, data: { status: 'PENDING', revision: { increment: 1 }, completedQty: null, completedAt: null, workDate: null } })).rejects.toThrow();
    await reviewProductionFact({ jobId: completed.id, jobRevision: completed.revision, reviewRevision: obligation.revision, mode: 'DISMISS_WAGE', reason: '根据留存凭据确认此前已另行支付，无需补发' }, admin);
    expect((await db.productionFactReview.findUniqueOrThrow({ where: { jobId: completed.id } })).status).toBe('DISMISSED');
    expect((await db.productionJob.findUniqueOrThrow({ where: { id: completed.id } })).status).toBe('COMPLETED');
    // 待补发未关闭前成本仍有工资义务待核。
    expect((await getAnalyticsReport(admin, costFilters)).metrics[2].value).toBeNull();
    const due = await db.productionWageSupplement.findFirstOrThrow({ where: { jobId: completed.id, status: 'DUE' } });
    await closeProductionWageSupplement({ supplementId: due.id, revision: due.revision, reason: '已线下补付' }, admin);
    // 协作提成 20 元与负责人补登提成都计入人工成本：100 - 材料 10 - 协作 20 - 负责人补登提成。
    expect((await getAnalyticsReport(admin, costFilters)).metrics[2].value).toBe(new Decimal(70).minus(ownerBaseline).toFixed(2));
    // 选项 A：补登记的负责人同样可在补登提成基线上上调，增加部分记待补发；原结算不变。
    const raised = (Number(ownerBaseline) + 5).toFixed(2);
    await allocateProductionWages({ jobId: completed.id, requestKey: randomUUID(), reason: '核实本人补登产量', allocations: [
      { workerId: worker.id, amount: raised, expectedRevision: -1, expectedSettledAmount: ownerBaseline },
      { workerId: collaborator.id, amount: '20.00', expectedRevision: -1, expectedSettledAmount: '20.00' }] }, admin);
    const ownerRow = await db.productionWageSupplement.findFirstOrThrow({ where: { jobId: completed.id, workerId: worker.id } });
    expect([ownerRow.settlementId, ownerRow.previousAmount.toFixed(2), ownerRow.commissionAmount.toFixed(2), ownerRow.status]).toEqual([receipt.id, ownerBaseline, '5.00', 'DUE']);
    expect(await db.pieceworkSettlement.findUniqueOrThrow({ where: { id: receipt.id } })).toEqual(before);
    expect(await db.productionWage.count({ where: { jobId: completed.id } })).toBe(0);
    // 未关闭前成本待核；关闭后负责人按补登提成 + 上调 5 元计入，不只计增量。
    expect((await getAnalyticsReport(admin, costFilters)).metrics[2].value).toBeNull();
    await closeProductionWageSupplement({ supplementId: ownerRow.id, revision: ownerRow.revision, reason: '已线下补付' }, admin);
    expect((await getAnalyticsReport(admin, costFilters)).metrics[2].value).toBe(new Decimal(70).minus(raised).toFixed(2));
  });

  it('resuming with a pending cancellation does not notify until the last request closes', async () => {
    worker = await newWorker(); const f = await assigned();
    await holdFactoryOrder({ orderId: f.order.id, reasonCode: 'DESIGN_ERROR', reasonNote: '暂停核对', affectedFigs: [], idempotencyKey: randomUUID() }, admin);
    const order = await db.order.findUniqueOrThrow({ where: { id: f.order.id } }); const sales = { id: order.submitterId, role: 'SALES' as const };
    const request = await createOrderChangeRequest({ orderId: order.id, expectedRevision: order.revision, expectedWorkOrderVersion: order.workOrderVersion, type: 'CANCEL', reason: '先核实生产', items: [] }, sales);
    await registerProductionCompletion({ ...completion(f.job), mode: 'BACKFILL', workDate: todayShanghai(), reason: '暂停前已经生产' }, admin);
    await resumeFactoryOrder({ orderId: order.id, holdDecisionId: await latestHoldId(order.id), recoveryEvidence: { production: '实际数量已核定，取消待审批' }, idempotencyKey: randomUUID() }, admin);
    expect((await db.order.findUniqueOrThrow({ where: { id: order.id } })).status).toBe('RELEASED');
    expect((await db.order.findUniqueOrThrow({ where: { id: order.id } })).completedAt).toBeNull();
    await withdrawOrderChangeRequest({ requestId: request.id }, sales);
    expect((await db.order.findUniqueOrThrow({ where: { id: order.id } })).status).toBe('PACKING');
    expect(vi.mocked(dispatchNotification).mock.calls.filter(([event, payload]) => event === 'ORDER_COMPLETED' && 'orderId' in payload && payload.orderId === order.id)).toHaveLength(1);
  });

  it('metadata-only approvals retain the accepted 990, original completion time and one notification', async () => {
    worker = await newWorker(); const f = await assigned();
    await registerProductionCompletion({ ...completion(f.job, '990'), reason: '实际成品' }, worker);
    const pending = await db.productionJob.findUniqueOrThrow({ where: { id: f.job.id } });
    await registerProductionCompletion({ ...completion(pending, '990'), mode: 'APPROVE', reason: '核定完成' }, admin);
    const original = await db.order.findUniqueOrThrow({ where: { id: f.order.id } }); const sales = { id: original.submitterId, role: 'SALES' as const };
    for (const promisedDate of ['2026-10-03', '2026-10-04']) {
      const order = await db.order.findUniqueOrThrow({ where: { id: f.order.id } });
      const request = await createOrderChangeRequest({ orderId: order.id, expectedRevision: order.revision, expectedWorkOrderVersion: order.workOrderVersion, type: 'MODIFY', modifyKind: 'OTHER', reason: '交期协商', items: [], promisedDate: new Date(promisedDate) }, sales);
      const quote = await previewOrderChangeRequestPricing(request.id, admin);
      await reviewOrderChangeRequest({ requestId: request.id, decision: 'APPROVE', reviewRemark: '同意调整交期', expectedPriceRevision: quote.priceRevision, expectedProductionFactsToken: quote.productionFactsToken, pendingChargeResolutions: [] }, admin);
      const after = await db.order.findUniqueOrThrow({ where: { id: order.id } });
      expect(after.status).toBe('PACKING'); expect(after.completedAt).toEqual(original.completedAt);
      const task = await db.productionJob.findFirstOrThrow({ where: { orderId: order.id, workOrderVersion: after.workOrderVersion } });
      expect(task.status).toBe('CARRIED'); expect(task.plannedQty.toString()).toBe('0');
    }
    expect(await db.productionWage.count({ where: { job: { orderId: f.order.id } } })).toBe(1);
    expect(vi.mocked(dispatchNotification).mock.calls.filter(([event, payload]) => event === 'ORDER_COMPLETED' && 'orderId' in payload && payload.orderId === f.order.id)).toHaveLength(1);
  });

  it.each(['COMPLETE', 'BACKFILL'] as const)('continues unfinished physical work across metadata edits and pays once via %s', async mode => {
    worker = await newWorker(); const f = await assigned();
    const priorDay = new Date(`${todayShanghai()}T00:00:00Z`); priorDay.setUTCDate(priorDay.getUTCDate() - 1);
    await db.productionOperation.update({ where: { id: f.job.operationId! }, data: { createdAt: priorDay } });
    if (mode === 'BACKFILL') await historicalRate(worker.id, priorDay);
    // A scan means final completion: the 400 already physically made are still
    // part of the original 1,000-piece task, not an invented completed batch.
    const before = await db.order.findUniqueOrThrow({ where: { id: f.order.id } });
    const request = await createOrderChangeRequest({ orderId: before.id, expectedRevision: before.revision, expectedWorkOrderVersion: before.workOrderVersion, type: 'MODIFY', modifyKind: 'OTHER', reason: '已做部分、继续生产，仅调整交期', items: [], promisedDate: new Date('2026-10-05') }, { id: before.submitterId, role: 'SALES' });
    const quote = await previewOrderChangeRequestPricing(request.id, admin);
    await reviewOrderChangeRequest({ requestId: request.id, decision: 'APPROVE', reviewRemark: '继续原任务', expectedPriceRevision: quote.priceRevision, expectedProductionFactsToken: quote.productionFactsToken, pendingChargeResolutions: [] }, admin);
    const after = await db.order.findUniqueOrThrow({ where: { id: before.id } });
    const next = await db.productionJob.findFirstOrThrow({ where: { orderId: before.id, workOrderVersion: after.workOrderVersion } });
    expect(after.status).toBe('RELEASED'); expect(after.completedAt).toBeNull();
    expect(next.workerId).toBe(worker.id); expect(next.plannedQty.toString()).toBe('1000'); expect(next.manualPricing).toBe(false);
    expect(await db.productionWage.count({ where: { job: { orderId: before.id } } })).toBe(0);
    expect((await db.productionFactReview.findUniqueOrThrow({ where: { jobId: f.job.id } })).evidence).toMatchObject({ resolution: 'CONTINUED', nextJobId: next.id });
    const input = mode === 'BACKFILL' ? { ...completion(next), mode, workDate: priorDay.toISOString().slice(0, 10), reason: '原任务实际生产日补登记' } : completion(next);
    await registerProductionCompletion(input, mode === 'BACKFILL' ? admin : worker);
    await registerProductionCompletion(input, mode === 'BACKFILL' ? admin : worker);
    const wage = await db.productionWage.findFirstOrThrow({ where: { jobId: next.id } });
    expect(wage.amount?.toString()).toBe('200');
    expect(await db.productionWage.count({ where: { job: { orderId: before.id } } })).toBe(1);
    expect((await db.order.findUniqueOrThrow({ where: { id: before.id } })).status).toBe('PACKING');
  });

  it('preserves physical completion when a repriced reduction requires no new production', async () => {
    worker = await newWorker(); const f = await assigned();
    await registerProductionCompletion({ ...completion(f.job, '990'), reason: '实际成品' }, worker);
    const pending = await db.productionJob.findUniqueOrThrow({ where: { id: f.job.id } });
    await registerProductionCompletion({ ...completion(pending, '990'), mode: 'APPROVE', reason: '核定完成' }, admin);
    const before = await db.order.findUniqueOrThrow({ where: { id: f.order.id } });
    await db.$transaction(async tx => {
      await tx.orderItem.update({ where: { id: f.order.items[0].id }, data: { quantity: 995 } });
      await tx.orderPackagingGroup.updateMany({ where: { orderId: before.id }, data: { actualBagCount: 995 } });
      await tx.order.update({ where: { id: before.id }, data: { workOrderVersion: 2, completedAt: null } });
      await activateProductionOperationsInTx(tx, before.id, admin, undefined, { targetStatus: 'PACKING', allowVersionRematerialization: true });
      await preserveCarriedCompletionInTx(tx, before.id, before.completedAt);
      const completed = await reconcileProductionOrderInTx(tx, before.id, admin.id, new Date());
      expect(completed.notification).toBeUndefined();
    });
    expect((await db.order.findUniqueOrThrow({ where: { id: before.id } })).completedAt).toEqual(before.completedAt);
    expect(await db.productionWage.count({ where: { job: { orderId: before.id } } })).toBe(1);
  });

  it('recovers a cancelled old request from original quantities and reprices only the real 310-piece successor', async () => {
    worker = await newWorker(); const f = await assigned();
    // Simulate persisted legacy data, without disabling any database protection.
    await db.productionJob.update({ where: { id: f.job.id }, data: { status: 'CANCELLED', requestedQty: '990', requestReason: '旧申请被历史版本取消', requestedAt: new Date(), workDate: new Date(`${todayShanghai()}T00:00:00Z`) } });
    await db.$transaction(async tx => {
      await tx.orderItem.update({ where: { id: f.order.items[0].id }, data: { quantity: 1300 } });
      await tx.orderPackagingGroup.updateMany({ where: { orderId: f.order.id }, data: { actualBagCount: 1300 } });
      await tx.order.update({ where: { id: f.order.id }, data: { workOrderVersion: 2 } });
      await activateProductionOperationsInTx(tx, f.order.id, admin, undefined, { targetStatus: 'RELEASED', allowVersionRematerialization: true });
    });
    const next = await db.productionJob.findFirstOrThrow({ where: { orderId: f.order.id, workOrderVersion: 2 } });
    await reviewProductionFact({ jobId: f.job.id, jobRevision: f.job.revision, reviewRevision: -1, mode: 'OPEN', reason: '核对旧申请漏计工资' }, admin);
    await expect(registerProductionCompletion(completion(next, '1300'), worker)).rejects.toThrow('先核对');
    await reviewProductionFact({ jobId: next.id, jobRevision: next.revision, reviewRevision: -1, mode: 'UNPRODUCED', reason: '新版尚未开工', notActuallyProduced: true }, admin);
    const review = await db.productionFactReview.findUniqueOrThrow({ where: { jobId: f.job.id } });
    const recover = { ...completion(f.job, '990'), mode: 'RECOVER' as const, reviewRevision: review.revision, reason: '原日确实已生产 990' };
    await registerProductionCompletion(recover, admin); await registerProductionCompletion(recover, admin);
    const recovered = await db.productionJob.findUniqueOrThrow({ where: { id: f.job.id } });
    expect(recovered.completedQty?.toString()).toBe('990'); expect(recovered.workDate?.toISOString().slice(0, 10)).toBe(todayShanghai());
    expect((await db.productionWage.findFirstOrThrow({ where: { jobId: f.job.id } })).amount?.toString()).toBe('198');
    expect(await db.productionWage.count({ where: { jobId: f.job.id } })).toBe(1);
    const corrected = await db.productionJob.findUniqueOrThrow({ where: { id: next.id } });
    expect(corrected.plannedQty.toString()).toBe('310'); expect(corrected.manualPricing).toBe(true);
    await registerProductionCompletion(completion(corrected, '310'), worker);
    expect((await db.order.findUniqueOrThrow({ where: { id: f.order.id } })).status).toBe('PACKING');
    const wage = await db.productionWage.findFirstOrThrow({ where: { jobId: next.id } });
    expect(wage.amount).toBeNull();
    await expect(lockPieceworkSettlement({ reporterId: worker.id, workDate: todayShanghai(), actor: admin, now: new Date(Date.now() + 86400000) })).rejects.toThrow();
    await allocateProductionWages({ jobId: next.id, requestKey: randomUUID(), reason: '核定改版新增提成', allocations: [{ workerId: worker.id, amount: '62', expectedRevision: wage.revision }] }, admin);
    const receipt = await lockPieceworkSettlement({ reporterId: worker.id, workDate: todayShanghai(), actor: admin, now: new Date(Date.now() + 86400000) });
    expect((await db.pieceworkSettlement.findUniqueOrThrow({ where: { id: receipt.id } })).payableAmount.toString()).toBe('260');
  });

  it('blocks direct SQL loss or date rewrites of a requested quantity, then settles only after resolution', async () => {
    worker = await newWorker(); const f = await assigned();
    await registerProductionCompletion({ ...completion(f.job, '990'), reason: '实际数量' }, worker);
    for (const status of ['PENDING', 'CANCELLED'] as const) await expect(db.productionJob.update({ where: { id: f.job.id }, data: { status, revision: { increment: 1 }, requestedQty: null, workDate: null } })).rejects.toThrow();
    await expect(db.productionJob.update({ where: { id: f.job.id }, data: { workDate: new Date('2026-01-01T00:00:00Z') } })).rejects.toThrow();
    const pending = await db.productionJob.findUniqueOrThrow({ where: { id: f.job.id } });
    const results = await Promise.allSettled([
      registerProductionCompletion({ ...completion(pending, '990'), mode: 'APPROVE', reason: '原日核定实际完成' }, admin),
      lockPieceworkSettlement({ reporterId: worker.id, workDate: todayShanghai(), actor: admin, now: new Date(Date.now() + 86400000) }),
    ]);
    expect(results[0].status).toBe('fulfilled');
    await lockPieceworkSettlement({ reporterId: worker.id, workDate: todayShanghai(), actor: admin, now: new Date(Date.now() + 86400000) });
    expect(await db.pieceworkSettlement.count({ where: { reporterId: worker.id } })).toBe(1);
    expect(await db.productionWageEntry.count({ where: { wage: { jobId: f.job.id } } })).toBe(1);
  });

  it.each([true, false])('recovers only the dependent craft with unrelated carried production (old request=%s)', async withRequest => {
    worker = await newWorker(); const f = await fixture(); const fullWorker = await newWorker();
    await db.user.update({ where: { id: fullWorker.id }, data: { machineType: 'WINDMILL' } });
    const fullCraft = await db.craft.findUniqueOrThrow({ where: { code: 'FLAT_FOIL_SINGLE' } });
    const second = await db.orderItem.create({ data: { orderId: f.order.id, name: '独立专版款', sequence: 2, quantity: 1000, craft: 'FULL', pricingRoute: 'CUSTOM_SINGLE_FLAT_FOIL', productStructure: 'STANDARD_ENVELOPE', foilTechnique: 'FLAT', frontFoilColors: ['亚金'], crafts: [fullCraft.id], paperType: '珠光纸' } });
    await db.orderPackagingGroup.create({ data: { orderId: f.order.id, sequence: 2, mode: 'SINGLE_STYLE', actualBagCount: 1000, lines: { create: { orderItemId: second.id, unitsPerBag: 1 } } } });
    const { targets } = await currentDispatchTargets(db, f.order.id);
    await publishProductionDispatch({ requestKey: randomUUID(), orders: [{ ...f.request.orders[0], assignments: Object.fromEntries(targets.map(target => [target.key, target.operationType === 'FULL' ? fullWorker.id : worker.id])) }] }, admin);
    const old = await db.productionJob.findFirstOrThrow({ where: { orderId: f.order.id, workerId: worker.id } });
    const other = await db.productionJob.findFirstOrThrow({ where: { orderId: f.order.id, workerId: fullWorker.id } });
    await db.productionJob.update({ where: { id: old.id }, data: { status: 'CANCELLED', ...(withRequest ? { requestedQty: '990', workDate: new Date(`${todayShanghai()}T00:00:00Z`) } : {}) } });
    await registerProductionCompletion(completion(other), fullWorker);
    const otherWage = await db.productionWage.findFirstOrThrow({ where: { jobId: other.id } });
    await db.$transaction(async tx => {
      await tx.orderItem.update({ where: { id: f.order.items[0].id }, data: { quantity: 1300 } });
      await tx.orderPackagingGroup.updateMany({ where: { orderId: f.order.id, sequence: 1 }, data: { actualBagCount: 1300 } });
      await tx.order.update({ where: { id: f.order.id }, data: { workOrderVersion: 2 } });
      await activateProductionOperationsInTx(tx, f.order.id, admin, undefined, { targetStatus: 'RELEASED', allowVersionRematerialization: true });
    });
    const next = await db.productionJob.findFirstOrThrow({ where: { orderId: f.order.id, workOrderVersion: 2, workerId: worker.id } });
    const carried = await db.productionJob.findFirstOrThrow({ where: { orderId: f.order.id, workOrderVersion: 2, workerId: fullWorker.id } });
    expect(carried.status).toBe('CARRIED');
    if (!withRequest) await reviewProductionFact({ jobId: old.id, jobRevision: old.revision, reviewRevision: -1, mode: 'UNPRODUCED', reason: '先前误以为未生产', notActuallyProduced: true }, admin);
    const previous = await db.productionFactReview.findUnique({ where: { jobId: old.id } });
    await reviewProductionFact({ jobId: old.id, jobRevision: old.revision, reviewRevision: previous?.revision ?? -1, mode: 'OPEN', reason: '核实旧版实际生产' }, admin);
    await reviewProductionFact({ jobId: next.id, jobRevision: next.revision, reviewRevision: -1, mode: 'UNPRODUCED', reason: '后续该工序尚未做', notActuallyProduced: true }, admin);
    const review = await db.productionFactReview.findUniqueOrThrow({ where: { jobId: old.id } });
    await registerProductionCompletion({ ...completion(old, '990'), mode: 'RECOVER', workDate: todayShanghai(), reviewRevision: review.revision, reason: '原师傅实际做 990' }, admin);
    const updated = await db.productionJob.findUniqueOrThrow({ where: { id: next.id } });
    expect(updated.plannedQty.toString()).toBe('310'); expect(updated.workerId).toBe(worker.id); expect(updated.manualPricing).toBe(true);
    expect(await db.productionJob.findUniqueOrThrow({ where: { id: carried.id } })).toEqual(carried);
    expect(await db.productionWage.findUniqueOrThrow({ where: { id: otherWage.id } })).toEqual(otherWage);
    expect((await db.productionWage.findFirstOrThrow({ where: { jobId: old.id } })).amount?.toString()).toBe('198');
    await registerProductionCompletion(completion(updated, '310'), worker);
    expect((await db.order.findUniqueOrThrow({ where: { id: f.order.id } })).status).toBe('PACKING');
  });

  it('does not include two full old requests in one smaller later fact or reopen an included fact', async () => {
    worker = await newWorker(); const f = await assigned(); const oldJobs = [f.job];
    await db.productionJob.update({ where: { id: f.job.id }, data: { status: 'CANCELLED', requestedQty: '990', workDate: new Date(`${todayShanghai()}T00:00:00Z`) } });
    for (const version of [2, 3]) {
      await db.$transaction(async tx => {
        await tx.order.update({ where: { id: f.order.id }, data: { workOrderVersion: version } });
        await activateProductionOperationsInTx(tx, f.order.id, admin, undefined, { targetStatus: 'RELEASED', allowVersionRematerialization: true });
      });
      const next = await db.productionJob.findFirstOrThrow({ where: { orderId: f.order.id, workOrderVersion: version } });
      if (version === 2) { oldJobs.push(next); await db.productionJob.update({ where: { id: next.id }, data: { status: 'CANCELLED', requestedQty: '990', workDate: new Date(`${todayShanghai()}T00:00:00Z`) } }); }
      else await registerProductionCompletion(completion(next), worker);
    }
    const later = await db.productionJob.findFirstOrThrow({ where: { orderId: f.order.id, workOrderVersion: 3 } });
    for (const old of oldJobs) await reviewProductionFact({ jobId: old.id, jobRevision: old.revision, reviewRevision: -1, mode: 'OPEN', reason: '核对旧申请' }, admin);
    const input = { jobId: oldJobs[0].id, jobRevision: oldJobs[0].revision, reviewRevision: 0, mode: 'INCLUDED_LATER' as const, relatedJobId: later.id, quantity: '990', workDate: todayShanghai(), confirmedIncluded: true, reason: '全部含在此登记' };
    await reviewProductionFact(input, admin);
    await expect(reviewProductionFact({ ...input, jobId: oldJobs[1].id, jobRevision: oldJobs[1].revision }, admin)).rejects.toThrow('数量不足');
    const resolved = await db.productionFactReview.findUniqueOrThrow({ where: { jobId: oldJobs[0].id } });
    const first = await db.productionJob.findUniqueOrThrow({ where: { id: oldJobs[0].id } });
    await expect(reviewProductionFact({ jobId: first.id, jobRevision: first.revision, reviewRevision: resolved.revision, mode: 'OPEN', reason: '不能重复恢复' }, admin)).rejects.toThrow('不能作为独立');
    await expect(db.productionFactReview.update({ where: { id: resolved.id }, data: { status: 'OPEN', revision: { increment: 1 } } })).rejects.toThrow();
    const unresolved = await db.productionFactReview.findUniqueOrThrow({ where: { jobId: oldJobs[1].id } });
    await expect(db.productionFactReview.update({ where: { id: unresolved.id }, data: { status: 'RESOLVED', evidence: { resolution: 'INCLUDED_LATER', relatedJobId: later.id, quantity: '990' }, resolvedById: admin.id, resolvedAt: new Date(), revision: { increment: 1 } } })).rejects.toThrow();
    expect(await db.productionWage.count({ where: { job: { orderId: f.order.id } } })).toBe(1);
  });

  it.each(['INCLUDED_LATER', 'ADDITIONAL', 'ADDITIONAL_SETTLED'] as const)('resolves historical conflict via %s without rewriting later wages', async mode => {
    worker = await newWorker(); const f = await assigned();
    await db.productionJob.update({ where: { id: f.job.id }, data: { status: 'CANCELLED', requestedQty: '990', workDate: new Date(`${todayShanghai()}T00:00:00Z`) } });
    await db.$transaction(async tx => {
      await tx.order.update({ where: { id: f.order.id }, data: { workOrderVersion: 2 } });
      await activateProductionOperationsInTx(tx, f.order.id, admin, undefined, { targetStatus: 'RELEASED', allowVersionRematerialization: true });
    });
    const next = await db.productionJob.findFirstOrThrow({ where: { orderId: f.order.id, workOrderVersion: 2 } });
    await registerProductionCompletion(completion(next), worker);
    const receipt = mode === 'ADDITIONAL_SETTLED' ? await lockPieceworkSettlement({ reporterId: worker.id, workDate: todayShanghai(), actor: admin, now: new Date(Date.now() + 86400000) }) : null;
    const ledger = receipt ? await db.pieceworkSettlement.findUniqueOrThrow({ where: { id: receipt.id } }) : null;
    const paid = await db.productionWage.findFirstOrThrow({ where: { jobId: next.id } });
    await reviewProductionFact({ jobId: f.job.id, jobRevision: f.job.revision, reviewRevision: -1, mode: 'OPEN', reason: '旧任务可能漏登记，需复核' }, admin);
    await expect(registerProductionCompletion({ ...completion(f.job), mode: 'RECOVER', reviewRevision: 0, workDate: todayShanghai(), reason: '核实旧生产' }, admin))
      .rejects.toMatchObject({ name: 'ProductionConflictError', orderId: f.order.id, message: expect.stringContaining('不能重复计产') });
    expect((await db.productionFactReview.findUniqueOrThrow({ where: { jobId: f.job.id } })).status).toBe('CONFLICT');
    expect(await db.productionWage.findUniqueOrThrow({ where: { id: paid.id } })).toEqual(paid);
    expect(await db.productionWage.count({ where: { jobId: f.job.id } })).toBe(0);
    const review = await db.productionFactReview.findUniqueOrThrow({ where: { jobId: f.job.id } });
    if (mode === 'INCLUDED_LATER') {
      const input = { jobId: f.job.id, jobRevision: f.job.revision, reviewRevision: review.revision, mode: 'INCLUDED_LATER' as const, relatedJobId: next.id, quantity: '990', workDate: todayShanghai(), confirmedIncluded: true, reason: '凭原记录确认旧数量已含在后续完成中' };
      await expect(reviewProductionFact(input, worker)).rejects.toThrow('管理员');
      await expect(reviewProductionFact({ ...input, quantity: '500' }, admin)).rejects.toThrow('旧申请必须全部');
      await reviewProductionFact(input, admin); await reviewProductionFact(input, admin);
      expect((await db.productionJob.findUniqueOrThrow({ where: { id: f.job.id } })).status).toBe('CANCELLED');
      expect(await db.productionWage.count({ where: { jobId: f.job.id } })).toBe(0);
      expect((await db.productionFactReview.findUniqueOrThrow({ where: { jobId: f.job.id } })).evidence).toMatchObject({ resolution: 'INCLUDED_LATER', relatedJobId: next.id });
    } else {
      const input = { ...completion(f.job, '990'), mode: 'RECOVER' as const, reviewRevision: review.revision, workDate: todayShanghai(), reason: '凭原单核实另做过 990 个', confirmedAdditionalProduction: true, confirmedSettledDay: mode === 'ADDITIONAL_SETTLED' };
      await registerProductionCompletion(input, admin); await registerProductionCompletion(input, admin);
      const resolved = await db.productionFactReview.findUniqueOrThrow({ where: { jobId: f.job.id } });
      expect(resolved.status).toBe(mode === 'ADDITIONAL_SETTLED' ? 'WAGES_DUE' : 'RESOLVED');
      expect(resolved.evidence).toMatchObject({ resolution: 'ADDITIONAL_PRODUCTION', projectionPending: false });
      if (ledger) {
        expect(await db.productionWage.count({ where: { jobId: f.job.id } })).toBe(0);
        expect(await db.pieceworkSettlement.findUniqueOrThrow({ where: { id: ledger.id } })).toEqual(ledger);
      } else expect((await db.productionWage.findFirstOrThrow({ where: { jobId: f.job.id } })).amount?.toString()).toBe('198');
    }
    expect(await db.productionWage.findUniqueOrThrow({ where: { id: paid.id } })).toEqual(paid);
    expect(await db.productionFactReview.count({ where: { job: { orderId: f.order.id }, status: { in: ['OPEN', 'CONFLICT'] } } })).toBe(0);
  });

  it.each(['NONE', 'PACKING', 'PROGRESS', 'OUTSOURCE'] as const)('旧流程重做按实际待办决定是否直接完工（%s）', async pending => {
    const { order } = await fixture();
    const crafts = pending === 'PROGRESS' || pending === 'OUTSOURCE'
      ? [await db.craft.create({ data: { code: `REDO_${randomUUID()}`, name: `重做测试${randomUUID()}`, isOutsource: pending === 'OUTSOURCE' } })]
      : [];
    const craftIds = crafts.map(craft => craft.id);
    await db.order.update({ where: { id: order.id }, data: {
      status: 'SHIPPED', shippedAt: new Date(), simpleProduction: false,
      receiverName: '测试收件人', receiverPhone: '13800138000', receiverAddress: '广东省佛山市测试地址',
    } });
    await db.orderItem.update({ where: { id: order.items[0].id }, data: { craft: 'PRINT', crafts: craftIds, hasLocalFoil: false, frontFoilColors: [] } });
    if (pending !== 'PACKING') {
      await db.orderPackagingGroup.updateMany({ where: { orderId: order.id }, data: { mode: 'UNPACKED', actualBagCount: 0 } });
    }
    const request = { idempotencyKey: randomUUID(), sourceOrderId: order.id, cause: 'LOGISTICS_DAMAGE' as const, reason: '运输受潮',
      items: [{ sourceOrderItemId: order.items[0].id, quantity: 200, craftIds }] };
    const redo = await createReworkOrder(request, admin);
    await expect(createReworkOrder(request, admin)).resolves.toEqual(redo);
    const child = await db.order.findUniqueOrThrow({ where: { id: redo.id } });
    const where = { orderId: redo.id };
    expect(await db.productionOperation.count({ where })).toBe(pending === 'PACKING' ? 1 : 0);
    expect(await db.productionProgressStep.count({ where })).toBe(pending === 'PROGRESS' ? 1 : 0);
    expect(child.requiresOutsource).toBe(pending === 'OUTSOURCE');
    const ready = pending === 'NONE';
    expect(child.status).toBe(ready ? 'COMPLETED' : 'SCHEDULING');
    expect(child.completedAt !== null).toBe(ready);
    expect(await db.orderLog.count({ where: { ...where, action: 'STATUS_CHANGE' } })).toBe(ready ? 1 : 0);
    const events = vi.mocked(dispatchNotification).mock.calls.filter(([, payload]) => 'orderId' in payload && payload.orderId === redo.id);
    expect(events.filter(([event]) => event === 'ORDER_COMPLETED')).toHaveLength(ready ? 1 : 0);
    if (ready) expect(events.find(([event]) => event === 'ORDER_SUBMITTED')?.[1]).toMatchObject({ summary: '重做工单已提交，待发货' });
  });

  it('completes a packing-only rework with no fake production wages and one completion event', async () => {
    worker = await newWorker(); const f = await assigned(); await registerProductionCompletion(completion(f.job), worker);
    await db.order.update({ where: { id: f.order.id }, data: { status: 'SHIPPED', shippedAt: new Date(), receiverName: '测试收件人', receiverPhone: '13800138000', receiverAddress: '广东省佛山市测试地址' } });
    const redo = await createReworkOrder({ idempotencyKey: randomUUID(), sourceOrderId: f.order.id, cause: 'LOGISTICS_DAMAGE', reason: '仅重新入袋', items: [{ sourceOrderItemId: f.order.items[0].id, quantity: 200, craftIds: [] }] }, admin);
    expect((await db.order.findUniqueOrThrow({ where: { id: redo.id } })).status).toBe('PACKING');
    expect(await db.outsourceOrder.count({ where: { orderId: redo.id } })).toBe(0);
    expect((await db.orderLog.findMany({ where: { orderId: redo.id, action: 'PRODUCTION_COMPLETED' }, select: { remark: true } })))
      .toEqual([{ remark: '没有需要登记的生产步骤，转入打包' }]);
    expect(await db.productionJob.count({ where: { orderId: redo.id } })).toBe(0);
    expect(await db.productionWage.count({ where: { job: { orderId: redo.id } } })).toBe(0);
    expect(vi.mocked(dispatchNotification).mock.calls.filter(([event, payload]) => event === 'ORDER_COMPLETED' && 'orderId' in payload && payload.orderId === redo.id)).toHaveLength(1);
  });

  it('recovers an existing scheduling rework without duplicating its tasks, print or source wages', async () => {
    worker = await newWorker(); const f = await assigned(); await registerProductionCompletion(completion(f.job), worker);
    await db.order.update({ where: { id: f.order.id }, data: { status: 'SHIPPED', shippedAt: new Date(), receiverName: '测试收件人', receiverPhone: '13800138000', receiverAddress: '广东省佛山市测试地址' } });
    const redo = await createReworkOrder({ idempotencyKey: randomUUID(), sourceOrderId: f.order.id, cause: 'QUALITY', reason: '恢复夹具', items: [{ sourceOrderItemId: f.order.items[0].id, quantity: 200, craftIds: f.order.items[0].crafts }] }, admin);
    const old = await db.order.update({ where: { id: redo.id }, data: { status: 'SCHEDULING' } });
    const input = { orderId: old.id, revision: old.revision, version: old.workOrderVersion, mode: 'RELEASE_REWORK' as const, requestKey: randomUUID(), reason: '扫描确认旧版本未下发' };
    await expect(repairProductionMetadata(input, worker)).rejects.toThrow('管理员');
    await repairProductionMetadata(input, admin); await repairProductionMetadata(input, admin);
    expect((await db.order.findUniqueOrThrow({ where: { id: redo.id } })).status).toBe('RELEASED');
    expect(await db.orderPrintJob.count({ where: { orderId: redo.id } })).toBe(1);
    const job = await db.productionJob.findFirstOrThrow({ where: { orderId: redo.id } });
    await registerProductionCompletion(completion(job, '200'), worker);
    expect((await db.productionWage.findFirstOrThrow({ where: { jobId: f.job.id } })).amount?.toString()).toBe('200');
  });

  it('keeps first production automatic through an unproduced physical revision and repairs a legacy marker idempotently', async () => {
    worker = await newWorker(); const f = await assigned();
    await reviewProductionFact({ jobId: f.job.id, jobRevision: f.job.revision, reviewRevision: -1, mode: 'UNPRODUCED', reason: '确认未开工', notActuallyProduced: true }, admin);
    await db.$transaction(async tx => {
      await tx.orderItem.update({ where: { id: f.order.items[0].id }, data: { artworkVersion: '首次生产前改版' } });
      await tx.order.update({ where: { id: f.order.id }, data: { workOrderVersion: 2 } });
      await activateProductionOperationsInTx(tx, f.order.id, admin, undefined, { targetStatus: 'RELEASED', allowVersionRematerialization: true });
    });
    const next = await db.productionJob.findFirstOrThrow({ where: { orderId: f.order.id, workOrderVersion: 2 } });
    expect(next.manualPricing).toBe(false);
    await db.productionJob.update({ where: { id: next.id }, data: { manualPricing: true } });
    const order = await db.order.findUniqueOrThrow({ where: { id: f.order.id } });
    const repair = { orderId: order.id, revision: order.revision, version: 2, mode: 'FIX_FIRST_PRICING' as const, requestKey: randomUUID(), reason: '纠正旧版首次生产标记' };
    expect((await repairProductionMetadata(repair, admin)).replay).toBe(false);
    expect((await repairProductionMetadata(repair, admin)).replay).toBe(true);
    const corrected = await db.productionJob.findUniqueOrThrow({ where: { id: next.id } });
    await registerProductionCompletion(completion(corrected), worker);
    expect((await db.productionWage.findFirstOrThrow({ where: { jobId: next.id } })).amount?.toString()).toBe('200');
    const scan = await scanProductionRecovery();
    expect(scan.jobs.some(job => job.id === f.job.id)).toBe(true);
  });
});

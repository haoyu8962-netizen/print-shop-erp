import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { Role } from '@/generated/prisma/enums';
import { generateAgentMonthlyBillsForPeriod } from '@/lib/agent-monthly-billing/generation';
import { db } from '@/lib/db';
import { registerProductionCompletion } from '@/lib/production/completion-registration';
import { publishProductionDispatch } from '@/lib/production/dispatch';
import { currentDispatchTargets } from '@/lib/production/dispatch-targets';
import { createOrderChangeRequest, previewOrderCancellationSettlement, reviewOrderChangeRequest, type CancellationSettlementPreview } from '../change-request';
import { confirmProofTotal, createExternalDraft, createFixtureUser, disposableDatabase, submitWithLatestQuote, type FixtureActor } from './fixtures/external-order';

vi.mock('server-only', () => ({}));
vi.mock('@/lib/notification/dispatch', () => ({ dispatchNotification: vi.fn(), enqueueNotificationInTransaction: vi.fn() }));

const postgres = disposableDatabase ? describe : describe.skip;
const prefix = `proof_cancel_${randomUUID().replaceAll('-', '').slice(0, 16)}`;

// 每个用例都走完建单到结算的真实事务，单独放宽时限。
postgres.sequential('打样取消结算 · 真实数据库', { timeout: 30_000 }, () => {
  let admin: FixtureActor;
  let sales: FixtureActor;
  let worker: FixtureActor & { role: 'WORKER' };

  beforeAll(async () => {
    admin = await createFixtureUser(`${prefix}_admin`, Role.ADMIN, '打样取消管理员');
    sales = await createFixtureUser(`${prefix}_sales`, Role.SALES, '打样取消销售');
    worker = await createFixtureUser(`${prefix}_worker`, Role.WORKER, '打样取消师傅') as typeof worker;
  });

  /** 建单、提交、核价、派工并登记已产数量，再由销售申请取消。 */
  async function producedOrder(purpose: 'PROOF' | 'STANDARD', produced: number) {
    const orderId = await createExternalDraft(sales, { purpose, quantity: 1000, unitsPerBag: 1 });
    await submitWithLatestQuote(orderId, sales);
    if (purpose === 'PROOF') await confirmProofTotal(orderId, admin, '88.00');
    const ready = await db.order.findUniqueOrThrow({ where: { id: orderId } });
    expect(ready.status).toBe('CONFIRMED');
    const { targets } = await currentDispatchTargets(db, orderId);
    await publishProductionDispatch({ requestKey: randomUUID(), orders: [{ id: orderId, revision: ready.revision, version: ready.workOrderVersion,
      assignments: Object.fromEntries(targets.map(target => [target.key, worker.id])) }] }, admin);
    const job = await db.productionJob.findFirstOrThrow({ where: { orderId } });
    await registerProductionCompletion({ jobId: job.id, revision: job.revision, quantity: String(produced), mode: 'COMPLETE', reason: produced === 1000 ? '' : '仅完成部分数量' }, worker);
    if (produced !== 1000) {
      const pending = await db.productionJob.findUniqueOrThrow({ where: { id: job.id } });
      await registerProductionCompletion({ jobId: job.id, revision: pending.revision, quantity: String(produced), mode: 'APPROVE', reason: '逐箱核实' }, admin);
    }
    const order = await db.order.findUniqueOrThrow({ where: { id: orderId } });
    const request = await createOrderChangeRequest({ orderId, expectedRevision: order.revision, expectedWorkOrderVersion: order.workOrderVersion, type: 'CANCEL', reason: '客户不再需要', items: [] }, sales);
    return { orderId, requestId: request.id };
  }
  function approval(requestId: string, producedQty: number, preview: CancellationSettlementPreview) {
    return { requestId, decision: 'APPROVE' as const, reviewRemark: null, producedQty, pendingChargeResolutions: [],
      expectedPriceRevision: preview.priceRevision, expectedQuoteToken: preview.quoteToken, expectedProductionFactsToken: preview.productionFactsToken };
  }
  async function settlement(orderId: string) {
    const order = await db.order.findUniqueOrThrow({ where: { id: orderId } });
    const log = await db.orderLog.findFirst({ where: { orderId, action: 'CHANGE_REQUEST_CANCEL_APPROVED' } });
    return { status: order.status, confirmedFee: order.confirmedFee?.toFixed(2), settledFee: order.settledFee?.toFixed(2) ?? null, audit: log?.changedFields ?? null };
  }

  it('打样全部完工后取消按整单价结算，不再加收加工、装袋和纸箱费，月账单采用同一金额', async () => {
    const { orderId, requestId } = await producedOrder('PROOF', 1000);
    const preview = await previewOrderCancellationSettlement({ requestId, producedQty: 1000 }, admin);
    expect(preview).toMatchObject({ referenceSettleFee: '88.00',
      components: { itemProcessing: '0.00', bagging: '0.00', carton: '0.00', preservedManualCharges: '88.00', shipping: '0.00' } });
    // 不填最终金额即采用参考价，与页面默认填入参考价等价。
    await reviewOrderChangeRequest(approval(requestId, 1000, preview), admin);
    expect(await settlement(orderId)).toMatchObject({ status: 'CANCELLED', confirmedFee: '88.00', settledFee: '88.00',
      audit: { referenceSettleFee: { after: '88.00' }, settledFee: { after: '88.00' }, settlementDelta: { after: '0.00' } } });

    const { settledAt } = await db.order.findUniqueOrThrow({ where: { id: orderId } });
    const period = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit' }).format(settledAt!);
    await generateAgentMonthlyBillsForPeriod(period, admin, { now: new Date(settledAt!.getTime() + 40 * 86_400_000) });
    const item = await db.agentMonthlyBillItem.findUniqueOrThrow({ where: { orderId }, include: { bill: true } });
    expect([item.settledFeeSnapshot, item.bill.memberSubtotal, item.bill.totalAmount].map(value => value.toFixed(2))).toEqual(['88.00', '88.00', '88.00']);
    expect(item.settlementDetailSnapshot).toMatchObject({ kind: 'CANCELLATION', settlementAmount: '88.00' });
  });

  it('打样部分完工时整单价不能按数量推算，必须由管理员核定金额并填写依据', async () => {
    const { orderId, requestId } = await producedOrder('PROOF', 500);
    const preview = await previewOrderCancellationSettlement({ requestId, producedQty: 500 }, admin);
    expect(preview).toMatchObject({ referenceSettleFee: '88.00', calculation: 'PROOF_PARTIAL_MANUAL_V1',
      components: { itemProcessing: '0.00', bagging: '0.00', carton: '0.00', preservedManualCharges: '88.00' } });
    for (const incomplete of [{}, { settleFee: '88.00' }, { settleFeeAdjustmentReason: '只有依据没有金额' }]) {
      await expect(reviewOrderChangeRequest({ ...approval(requestId, 500, preview), ...incomplete }, admin)).rejects.toThrow('打样只完成部分数量');
    }
    expect(await settlement(orderId)).toMatchObject({ settledFee: null, audit: null });
    await reviewOrderChangeRequest({ ...approval(requestId, 500, preview), settleFee: '44.00', settleFeeAdjustmentReason: '完成一半，与客户核定' }, admin);
    expect(await settlement(orderId)).toMatchObject({ status: 'CANCELLED', confirmedFee: '88.00', settledFee: '44.00',
      audit: { producedQty: { after: 500 }, referenceSettleFee: { after: '88.00' }, settlementDelta: { after: '-44.00' },
        settlementAdjustmentReason: { after: '完成一半，与客户核定' }, calculation: { after: 'PROOF_PARTIAL_MANUAL_V1' } } });
  });

  it.each([
    [1000, { itemProcessing: '170.00', bagging: '100.00', carton: '3.00' }, '273.00'],
    [500, { itemProcessing: '105.00', bagging: '50.00', carton: '1.00' }, '156.00'],
  ] as const)('普通工单已产 %s 个取消仍按已产数量计算加工、装袋和纸箱费', async (produced, components, total) => {
    const { orderId, requestId } = await producedOrder('STANDARD', produced);
    const preview = await previewOrderCancellationSettlement({ requestId, producedQty: produced }, admin);
    expect(preview).toMatchObject({ referenceSettleFee: total, calculation: 'CURRENT_PUBLISHED_ENGINE_V1',
      components: { ...components, preservedManualCharges: '0.00', shipping: '0.00' } });
    await reviewOrderChangeRequest(approval(requestId, produced, preview), admin);
    expect(await settlement(orderId)).toMatchObject({ status: 'CANCELLED', settledFee: total });
  });
});

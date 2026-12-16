import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { Role } from '@/generated/prisma/enums';
import { db } from '@/lib/db';
import { registerProductionCompletion } from '@/lib/production/completion-registration';
import { publishProductionDispatch } from '@/lib/production/dispatch';
import { currentDispatchTargets } from '@/lib/production/dispatch-targets';
import { createOrderChangeRequest, previewOrderCancellationSettlement, reviewOrderChangeRequest, type CancellationSettlementPreview } from '../change-request';
import { createExternalDraft, createFixtureUser, disposableDatabase, submitWithLatestQuote, type FixtureActor } from './fixtures/external-order';

vi.mock('server-only', () => ({}));
vi.mock('@/lib/notification/dispatch', () => ({ dispatchNotification: vi.fn(), enqueueNotificationInTransaction: vi.fn() }));

const postgres = disposableDatabase ? describe : describe.skip;
const prefix = `mixed_cancel_${randomUUID().replaceAll('-', '').slice(0, 16)}`;

// 每个用例都走完建单到结算的真实事务，单独放宽时限。
postgres.sequential('混装工单取消结算 · 真实数据库', { timeout: 30_000 }, () => {
  let admin: FixtureActor;
  let sales: FixtureActor;
  let worker: FixtureActor & { role: 'WORKER' };

  beforeAll(async () => {
    admin = await createFixtureUser(`${prefix}_admin`, Role.ADMIN, '混装取消管理员');
    sales = await createFixtureUser(`${prefix}_sales`, Role.SALES, '混装取消销售');
    worker = await createFixtureUser(`${prefix}_worker`, Role.WORKER, '混装取消师傅') as typeof worker;
  });

  /** 两款各 1,000 个、每袋各 1 个；师傅报总数，管理员核定各款数量，再由销售申请取消。 */
  async function producedOrder(first: number, second: number) {
    const orderId = await createExternalDraft(sales, { quantity: 1000, unitsPerBag: 1, mixedSecondStyle: true });
    await submitWithLatestQuote(orderId, sales);
    const ready = await db.order.findUniqueOrThrow({ where: { id: orderId }, include: { items: { orderBy: { sequence: 'asc' } } } });
    expect(ready.status).toBe('CONFIRMED');
    const { targets } = await currentDispatchTargets(db, orderId);
    await publishProductionDispatch({ requestKey: randomUUID(), orders: [{ id: orderId, revision: ready.revision, version: ready.workOrderVersion,
      assignments: Object.fromEntries(targets.map(target => [target.key, worker.id])) }] }, admin);
    const job = await db.productionJob.findFirstOrThrow({ where: { orderId } });
    const quantity = String(first + second);
    await registerProductionCompletion({ jobId: job.id, revision: job.revision, quantity, mode: 'COMPLETE', reason: '仅完成部分数量' }, worker);
    const pending = await db.productionJob.findUniqueOrThrow({ where: { id: job.id } });
    await registerProductionCompletion({ jobId: job.id, revision: pending.revision, quantity, mode: 'APPROVE', reason: '逐款核实',
      itemQuantities: { [ready.items[0]!.id]: String(first), [ready.items[1]!.id]: String(second) } }, admin);
    const order = await db.order.findUniqueOrThrow({ where: { id: orderId } });
    const request = await createOrderChangeRequest({ orderId, expectedRevision: order.revision, expectedWorkOrderVersion: order.workOrderVersion, type: 'CANCEL', reason: '客户不再需要', items: [] }, sales);
    return { orderId, requestId: request.id, allocation: [first, second].map((producedQty, index) => ({ orderItemId: ready.items[index]!.id, producedQty })) };
  }
  function approval(requestId: string, producedQty: number, preview: CancellationSettlementPreview) {
    return { requestId, decision: 'APPROVE' as const, reviewRemark: null, producedQty, pendingChargeResolutions: [],
      expectedPriceRevision: preview.priceRevision, expectedQuoteToken: preview.quoteToken, expectedProductionFactsToken: preview.productionFactsToken };
  }

  it.each([
    [1000, 0, { itemProcessing: '170.00', carton: '3.00' }, '173.00'],
    [501, 500, { itemProcessing: '210.13', carton: '5.00' }, '215.13'],
  ] as const)('各款已产 %s 和 %s 个不能换算袋数时，列出可核算的费用并由管理员核定金额', async (first, second, components, reference) => {
    const producedQty = first + second;
    const { orderId, requestId, allocation } = await producedOrder(first, second);
    const preview = await previewOrderCancellationSettlement({ requestId, producedQty }, admin);
    expect(preview).toMatchObject({ referenceSettleFee: reference, calculation: 'MIXED_PACKAGING_MANUAL_V1', allocation,
      components: { ...components, bagging: '0.00', preservedManualCharges: '0.00', shipping: '0.00' } });

    for (const incomplete of [{}, { settleFee: reference }, { settleFeeAdjustmentReason: '只有依据没有金额' }]) {
      await expect(reviewOrderChangeRequest({ ...approval(requestId, producedQty, preview), ...incomplete }, admin)).rejects.toThrow('不能换算包装数量');
    }
    expect(await db.order.findUniqueOrThrow({ where: { id: orderId } })).toMatchObject({ status: 'PACKING', settledFee: null });

    await reviewOrderChangeRequest({ ...approval(requestId, producedQty, preview), settleFee: '250.00', settleFeeAdjustmentReason: '现场清点已装 400 袋' }, admin);
    const order = await db.order.findUniqueOrThrow({ where: { id: orderId }, include: { packagingGroups: true } });
    expect([order.status, order.settledFee?.toFixed(2), order.packagingGroups[0]?.actualBagCount]).toEqual(['CANCELLED', '250.00', 1000]);
    const log = await db.orderLog.findFirstOrThrow({ where: { orderId, action: 'CHANGE_REQUEST_CANCEL_APPROVED' } });
    expect(log.changedFields).toMatchObject({ referenceSettleFee: { after: reference }, settledFee: { after: '250.00' },
      settlementAdjustmentReason: { after: '现场清点已装 400 袋' }, calculation: { after: 'MIXED_PACKAGING_MANUAL_V1' }, producedAllocation: { after: allocation } });
  });

  it('各款已产数量能换算成相同袋数时仍自动计算入袋费', async () => {
    const { orderId, requestId } = await producedOrder(500, 500);
    const preview = await previewOrderCancellationSettlement({ requestId, producedQty: 1000 }, admin);
    expect(preview).toMatchObject({ referenceSettleFee: '313.00', calculation: 'CURRENT_PUBLISHED_ENGINE_V1' });
    expect(Number(preview.components.bagging)).toBeGreaterThan(0);
    await reviewOrderChangeRequest(approval(requestId, 1000, preview), admin);
    expect((await db.order.findUniqueOrThrow({ where: { id: orderId } })).settledFee?.toFixed(2)).toBe('313.00');
  });
});

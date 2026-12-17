import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { Role } from '@/generated/prisma/enums';
import { db } from '@/lib/db';
import { registerProductionCompletion } from '@/lib/production/completion-registration';
import { publishProductionDispatch } from '@/lib/production/dispatch';
import { currentDispatchTargets } from '@/lib/production/dispatch-targets';
import { scanProduction } from '@/lib/production/__tests__/fixtures/scan-production';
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
  const scan = scanProduction(`${prefix}_scan`);

  beforeAll(async () => {
    admin = await createFixtureUser(`${prefix}_admin`, Role.ADMIN, '混装取消管理员');
    sales = await createFixtureUser(`${prefix}_sales`, Role.SALES, '混装取消销售');
    worker = await createFixtureUser(`${prefix}_worker`, Role.WORKER, '混装取消师傅') as typeof worker;
    await scan.createAccounts();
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

  /** 旧扫码流程只登记合计件数：两款合并为一道烫金工序，再由销售申请取消。 */
  async function scannedOrder(first: number, second: number, reported: number) {
    const orderId = await createExternalDraft(sales, { quantity: first, unitsPerBag: 5, mixedSecondStyle: second });
    await submitWithLatestQuote(orderId, sales);
    const { foiling } = await scan.release(orderId);
    expect(foiling).toHaveLength(1);
    await scan.report(foiling[0]!.id, worker, reported, reported);
    const order = await db.order.findUniqueOrThrow({ where: { id: orderId }, include: { items: { orderBy: { sequence: 'asc' } } } });
    expect(order.simpleProduction).toBe(false);
    const request = await createOrderChangeRequest({ orderId, expectedRevision: order.revision, expectedWorkOrderVersion: order.workOrderVersion, type: 'CANCEL', reason: '客户不再需要', items: [] }, sales);
    return { orderId, requestId: request.id, counted: (...quantities: number[]) => quantities.map((producedQty, index) => ({ orderItemId: order.items[index]!.id, producedQty })) };
  }

  it('只登记合计数量时，管理员逐款核对已产数量，预览与批准按同一分配自动计算入袋费', async () => {
    // 计划 500 和 496 个、每袋各 5 个；合计 490 个按计划推算为 246 和 244 个，袋数不同。
    const { orderId, requestId, counted } = await scannedOrder(500, 496, 490);
    const estimated = await previewOrderCancellationSettlement({ requestId, producedQty: 490 }, admin);
    expect(estimated).toMatchObject({ calculation: 'MIXED_PACKAGING_MANUAL_V1', allocationBasis: 'ESTIMATED', allocation: counted(246, 244) });

    const producedItems = counted(245, 245);
    const preview = await previewOrderCancellationSettlement({ requestId, producedQty: 490, producedItems }, admin);
    expect(preview).toMatchObject({ referenceSettleFee: '154.50', calculation: 'CURRENT_PUBLISHED_ENGINE_V1', allocationBasis: 'COUNTED', allocation: producedItems });

    const approve = { ...approval(requestId, 490, preview), producedItems, reviewRemark: '现场清点各 245 个' };
    await expect(reviewOrderChangeRequest({ ...approve, reviewRemark: null }, admin)).rejects.toThrow('请在审核备注中写明清点依据');
    await expect(reviewOrderChangeRequest({ ...approve, producedItems: undefined }, admin)).rejects.toThrow('参考结算价已变化');
    await expect(reviewOrderChangeRequest({ ...approve, producedItems: counted(250, 240) }, admin)).rejects.toThrow('参考结算价已变化');
    expect((await db.order.findUniqueOrThrow({ where: { id: orderId } })).settledFee).toBeNull();

    await reviewOrderChangeRequest(approve, admin);
    const cancelled = await db.order.findUniqueOrThrow({ where: { id: orderId } });
    expect([cancelled.status, cancelled.settledFee?.toFixed(2)]).toEqual(['CANCELLED', '154.50']);
    const log = await db.orderLog.findFirstOrThrow({ where: { orderId, action: 'CHANGE_REQUEST_CANCEL_APPROVED' } });
    expect(log.changedFields).toMatchObject({ producedAllocation: { after: producedItems }, producedAllocationBasis: { after: 'COUNTED' } });
    expect(log.remark).toBe('现场清点各 245 个');
  });

  it('逐款已产数量须覆盖全部款式、合计一致且不超过计划', async () => {
    const { requestId, counted } = await scannedOrder(500, 496, 490);
    const preview = (producedItems: ReturnType<typeof counted>) => previewOrderCancellationSettlement({ requestId, producedQty: 490, producedItems }, admin);
    await expect(preview(counted(490))).rejects.toThrow('请填写每一款的已产数量');
    await expect(preview([...counted(245, 245), { orderItemId: 'other', producedQty: 0 }])).rejects.toThrow('请填写每一款的已产数量');
    await expect(preview(counted(245, 244))).rejects.toThrow('逐款已产数量合计 489 个，须与已产数量 490 个一致');
    await expect(preview(counted(501, -11))).rejects.toThrow(/已产数量须在 0–500 个之间/);
    // 合计少于已登记的 490 个时，逐款填写也不能绕过。
    await expect(previewOrderCancellationSettlement({ requestId, producedQty: 480, producedItems: counted(240, 240) }, admin)).rejects.toThrow('已产数量不能小于已登记生产 490');
  });

  it('已逐款核定的生产不能填得更少，其余数量可以逐款补充', async () => {
    const { requestId, allocation } = await producedOrder(500, 480);
    const counted = (first: number, second: number) => [{ ...allocation[0]!, producedQty: first }, { ...allocation[1]!, producedQty: second }];
    expect(await previewOrderCancellationSettlement({ requestId, producedQty: 980 }, admin)).toMatchObject({ allocationBasis: 'RECORDED', allocation });
    await expect(previewOrderCancellationSettlement({ requestId, producedQty: 1000, producedItems: counted(490, 510) }, admin)).rejects.toThrow(/已产数量须在 500–1000 个之间/);
    expect(await previewOrderCancellationSettlement({ requestId, producedQty: 1000, producedItems: counted(500, 500) }, admin))
      .toMatchObject({ referenceSettleFee: '313.00', calculation: 'CURRENT_PUBLISHED_ENGINE_V1', allocationBasis: 'COUNTED' });
  });
});

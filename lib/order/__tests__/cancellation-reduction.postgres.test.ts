import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { Role } from '@/generated/prisma/enums';
import { db } from '@/lib/db';
import { createOrderChangeRequest, previewOrderCancellationSettlement, reviewOrderChangeRequest } from '../change-request';
import { saveOrderManualCharge } from '../commercial-details';
import { agreePrices, createSubmittedOrder, readPricedOrder } from './fixtures/change-request-pricing';
import { createFixtureUser, disposableDatabase, type FixtureActor } from './fixtures/external-order';

vi.mock('server-only', () => ({}));
vi.mock('@/lib/notification/dispatch', () => ({ dispatchNotification: vi.fn(), enqueueNotificationInTransaction: vi.fn() }));

const postgres = disposableDatabase ? describe : describe.skip;
const prefix = `cancel_cut_${randomUUID().replaceAll('-', '').slice(0, 12)}`;

postgres.sequential('有减免的工单取消结算 · 真实数据库', { timeout: 60_000 }, () => {
  let admin: FixtureActor;
  let sales: FixtureActor;

  beforeAll(async () => {
    admin = await createFixtureUser(`${prefix}_admin`, Role.ADMIN, '减免取消管理员');
    sales = await createFixtureUser(`${prefix}_sales`, Role.SALES, '减免取消销售');
  });

  /** 运费核定 300 元，再减免指定金额，然后申请取消。 */
  async function reducedOrder(reduction: string, mixed = false) {
    const orderId = await createSubmittedOrder(sales, mixed
      ? { quantities: [1000, 1000], unitsPerBag: 1, packaging: 'MIXED_STYLE' } : { quantities: [1000], unitsPerBag: 10, packaging: 'SINGLE_STYLE' });
    await agreePrices(orderId, admin, { shipping: { 0: '300.00' } });
    const { priceRevision } = await readPricedOrder(orderId);
    await saveOrderManualCharge({ orderId, chargeId: null, expectedPriceRevision: priceRevision, categoryCode: 'APPROVED_ADJUSTMENT', description: '售后折让',
      amount: reduction, reason: '客户协商', approvalReference: '审批单 1' }, admin);
    const order = await readPricedOrder(orderId);
    const request = await createOrderChangeRequest({ orderId, expectedRevision: order.revision, expectedWorkOrderVersion: order.workOrderVersion, type: 'CANCEL', reason: '客户不再需要', items: [] }, sales);
    return { orderId, requestId: request.id };
  }

  it('减免大于已产费用时列出各项费用，由管理员填写金额和依据后批准', async () => {
    const { orderId, requestId } = await reducedOrder('-280.00');
    const preview = await previewOrderCancellationSettlement({ requestId, producedQty: 100 }, admin);
    expect(preview).toMatchObject({ calculation: 'REDUCTION_EXCEEDS_MANUAL_V1', referenceSettleFee: '0.00', components: { preservedManualCharges: '-280.00' } });
    expect(Number(preview.components.itemProcessing)).toBeGreaterThan(0);

    const approval = { requestId, decision: 'APPROVE' as const, reviewRemark: null, producedQty: 100, pendingChargeResolutions: [],
      expectedPriceRevision: preview.priceRevision, expectedQuoteToken: preview.quoteToken, expectedProductionFactsToken: preview.productionFactsToken };
    for (const incomplete of [{}, { settleFee: '0.00' }, { settleFeeAdjustmentReason: '只有依据没有金额' }]) {
      await expect(reviewOrderChangeRequest({ ...approval, ...incomplete }, admin)).rejects.toThrow('减免大于已产费用，请核定最终结算金额并填写依据');
    }
    await reviewOrderChangeRequest({ ...approval, settleFee: '20.00', settleFeeAdjustmentReason: '与客户核定' }, admin);
    const order = await readPricedOrder(orderId);
    expect([order.status, order.settledFee?.toFixed(2)]).toEqual(['CANCELLED', '20.00']);
    const log = await db.orderLog.findFirstOrThrow({ where: { orderId, action: 'CHANGE_REQUEST_CANCEL_APPROVED' } });
    expect(log.changedFields).toMatchObject({ calculation: { after: 'REDUCTION_EXCEEDS_MANUAL_V1' }, settlementAdjustmentReason: { after: '与客户核定' } });
  });

  it('混装数量不能换算且合计为负时，同样没有参考价，并说明包装费未计入', async () => {
    const { orderId, requestId } = await reducedOrder('-300.00', true);
    const { items } = await readPricedOrder(orderId);
    const producedItems = items.map((item, index) => ({ orderItemId: item.id, producedQty: index === 0 ? 10 : 0 }));
    const preview = await previewOrderCancellationSettlement({ requestId, producedQty: 10, producedItems }, admin);
    expect(preview).toMatchObject({ calculation: 'REDUCTION_EXCEEDS_MANUAL_V1', uncountedPackaging: true, components: { preservedManualCharges: '-300.00' } });
  });

  it('合计不为负时参考价照常为各项之和', async () => {
    const { requestId } = await reducedOrder('-1.00');
    const { calculation, components, referenceSettleFee } = await previewOrderCancellationSettlement({ requestId, producedQty: 500 }, admin);
    expect(calculation).toBe('CURRENT_PUBLISHED_ENGINE_V1');
    const cents = [components.itemProcessing, components.bagging, components.carton, components.preservedManualCharges].reduce((sum, value) => sum + Math.round(Number(value) * 100), 0);
    expect(Math.round(Number(referenceSettleFee) * 100)).toBe(cents);
  });
});

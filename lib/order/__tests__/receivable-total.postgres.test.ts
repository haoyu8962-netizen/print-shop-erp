import { randomUUID } from 'node:crypto';
import Decimal from 'decimal.js';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { Role } from '@/generated/prisma/enums';
import { db } from '@/lib/db';
import { setOrderSfCollect } from '@/lib/order';
import { publishProductionDispatch } from '@/lib/production/dispatch';
import { currentDispatchTargets } from '@/lib/production/dispatch-targets';
import { adminFeeRows, feeEditorCommand, feeEditorReductionError } from '../admin-fee-draft';
import { createOrderChangeRequest, previewOrderChangeRequestPricing } from '../change-request';
import { deleteOrderManualCharge, saveOrderManualCharge } from '../commercial-details';
import { previewFulfillmentPricing } from '../fulfillment-pricing';
import { finalizeOrderPricing, previewOrderPricingReview } from '../pricing-review';
import { createExternalDraft, createFixtureUser, disposableDatabase, submitWithLatestQuote, type FixtureActor } from './fixtures/external-order';

vi.mock('server-only', () => ({}));
vi.mock('@/lib/notification/dispatch', () => ({ dispatchNotification: vi.fn(), enqueueNotificationInTransaction: vi.fn() }));

const postgres = disposableDatabase ? describe : describe.skip;
const prefix = `receivable_total_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
const limitMessage = (limit: string) => `减免会使工单合计低于加工费，减免合计最多 ${limit} 元，请调整减免金额后重试`;
const contactAdmin = '已有减免会使工单合计低于加工费，请联系管理员调整减免后重新提交';

postgres.sequential('减免不能使工单合计低于加工费 · 真实数据库', { timeout: 60_000 }, () => {
  let admin: FixtureActor;
  let sales: FixtureActor;
  let worker: FixtureActor;

  beforeAll(async () => {
    admin = await createFixtureUser(`${prefix}_admin`, Role.ADMIN, '减免核对管理员');
    sales = await createFixtureUser(`${prefix}_sales`, Role.SALES, '减免核对销售');
    worker = await createFixtureUser(`${prefix}_worker`, Role.WORKER, '减免核对师傅');
  });

  const readOrder = (orderId: string) => db.order.findUniqueOrThrow({ where: { id: orderId }, include: { items: true, shipments: true, customerCharges: { orderBy: { businessKey: 'asc' } } } });
  /** 核对失败后工单没有任何变化时使用。 */
  async function facts(orderId: string) {
    const order = await readOrder(orderId);
    return { total: order.totalAmount.toFixed(2), processing: order.processingAmount.toFixed(2), isSfCollect: order.isSfCollect, priceRevision: order.priceRevision, revision: order.revision,
      charges: order.customerCharges.map((row) => [row.businessKey, row.amount?.toFixed(2) ?? null, row.status]) };
  }
  async function submitted(released = false) {
    const orderId = await createExternalDraft(sales, { quantity: 1000, unitsPerBag: 10 });
    await submitWithLatestQuote(orderId, sales);
    if (!released) return orderId;
    const order = await readOrder(orderId);
    const { targets } = await currentDispatchTargets(db, orderId);
    await publishProductionDispatch({ requestKey: randomUUID(), orders: [{ id: orderId, revision: order.revision, version: order.workOrderVersion,
      assignments: Object.fromEntries(targets.map((target) => [target.key, worker.id])) }] }, admin);
    return orderId;
  }
  async function adjust(orderId: string, amount: string, chargeId: string | null = null) {
    const { priceRevision } = await readOrder(orderId);
    return saveOrderManualCharge({ orderId, chargeId, expectedPriceRevision: priceRevision, categoryCode: 'APPROVED_ADJUSTMENT', description: '售后折让', amount, reason: '客户协商', approvalReference: '审批单 1' }, admin);
  }
  /** 加工费以外的收费合计，即减免合计的上限。 */
  async function chargeTotal(orderId: string) {
    const order = await facts(orderId);
    return new Decimal(order.total).minus(order.processing);
  }
  /** 减免到上限，工单合计正好等于加工费。 */
  async function reducedToLimit(released = false) {
    const orderId = await submitted(released);
    const limit = (await chargeTotal(orderId)).toFixed(2);
    const { chargeId } = await adjust(orderId, `-${limit}`);
    return { orderId, limit, chargeId };
  }
  const guardOf = (order: Awaited<ReturnType<typeof readOrder>>) => ({ expectedOrderRevision: order.revision, expectedEditVersion: order.editVersion,
    expectedWorkOrderVersion: order.workOrderVersion, expectedPriceRevision: order.priceRevision, idempotencyKey: randomUUID() });

  it('新增或修改减免超过其他收费时提示上限，工单不变；减免到上限可以保存', async () => {
    const orderId = await submitted();
    const limit = await chargeTotal(orderId);
    expect(limit.gt(0)).toBe(true);
    const before = await facts(orderId);
    await expect(adjust(orderId, limit.plus('0.01').negated().toFixed(2))).rejects.toThrow(limitMessage(limit.toFixed(2)));
    expect(await facts(orderId)).toEqual(before);

    const { chargeId } = await adjust(orderId, limit.negated().toFixed(2));
    const reduced = await facts(orderId);
    expect(reduced.total).toBe(reduced.processing);
    await expect(adjust(orderId, limit.plus(5).negated().toFixed(2), chargeId)).rejects.toThrow(limitMessage(limit.toFixed(2)));
    await expect(adjust(orderId, '-1.00')).rejects.toThrow(limitMessage(limit.toFixed(2)));
    expect(await facts(orderId)).toEqual(reduced);
  });

  it('移除附加收费后剩余减免超过其他收费时提示上限，收费保留', async () => {
    const orderId = await submitted();
    const limit = await chargeTotal(orderId);
    const { priceRevision } = await readOrder(orderId);
    const sample = await saveOrderManualCharge({ orderId, chargeId: null, expectedPriceRevision: priceRevision, categoryCode: 'SAMPLE_FEE', description: '打样', amount: '20.00', reason: '客户打样', approvalReference: null }, admin);
    await adjust(orderId, limit.plus(20).negated().toFixed(2));
    const before = await facts(orderId);
    await expect(deleteOrderManualCharge({ orderId, chargeId: sample.chargeId, expectedPriceRevision: before.priceRevision, reason: '取消打样费' }, admin)).rejects.toThrow(limitMessage(limit.toFixed(2)));
    expect(await facts(orderId)).toEqual(before);
  });

  it('编辑全部收费时，填写过程和保存都提示减免上限', async () => {
    const { orderId, limit } = await reducedToLimit();
    const before = await facts(orderId);
    const review = await previewOrderPricingReview(orderId, admin, new Date(), true);
    const rows = adminFeeRows(review);
    expect(feeEditorReductionError(review, rows, {})).toBeNull();
    const shipping = rows.find((row) => row.key.endsWith(':shipping'))!.fields[0]!;
    const values = { [shipping.key]: new Decimal(shipping.value).minus(1).toFixed(2) };
    const message = limitMessage(new Decimal(limit).minus(1).toFixed(2));
    expect(feeEditorReductionError(review, rows, values)).toBe(message);
    await expect(finalizeOrderPricing(feeEditorCommand(review, values, '调低快递费'), admin)).rejects.toThrow(message);
    expect(await facts(orderId)).toEqual(before);
  });

  it('更正物流费用改为到付或调低快递费时，预览即提示减免上限', async () => {
    const { orderId, limit } = await reducedToLimit(true);
    const before = await facts(orderId);
    const order = await readOrder(orderId);
    const shipping = order.customerCharges.find((row) => row.businessKey.endsWith('SHIPPING_FEE'))!.amount!.toFixed(2);
    await expect(previewFulfillmentPricing({ orderId, isSfCollect: true, shipments: [] }, admin)).rejects.toThrow(limitMessage(new Decimal(limit).minus(shipping).toFixed(2)));
    const shipments = [{ shipmentId: order.shipments[0]!.id, destinationProvince: '广东', weightKg: null, shippingFee: new Decimal(shipping).minus(1).toFixed(2), customerChargeOverrideReason: '协议价' }];
    await expect(previewFulfillmentPricing({ orderId, isSfCollect: false, shipments }, admin)).rejects.toThrow(limitMessage(new Decimal(limit).minus(1).toFixed(2)));
    expect(await facts(orderId)).toEqual(before);
  });

  it.each([['下发生产前', false], ['下发生产后', true]] as const)('%s改为顺丰到付会使合计低于加工费时，销售看到联系管理员的提示，管理员看到减免上限', async (_name, released) => {
    const { orderId, limit } = await reducedToLimit(released);
    const before = await facts(orderId);
    const order = await readOrder(orderId);
    const shipping = order.customerCharges.find((row) => row.businessKey.endsWith('SHIPPING_FEE'))!.amount!.toFixed(2);
    await expect(setOrderSfCollect(orderId, true, sales, [], guardOf(order))).rejects.toThrow(contactAdmin);
    await expect(setOrderSfCollect(orderId, true, admin, [], guardOf(order))).rejects.toThrow(limitMessage(new Decimal(limit).minus(shipping).toFixed(2)));
    expect(await facts(orderId)).toEqual(before);
  });

  it('修改申请减少数量后快递费降低，审批预览提示减免上限', async () => {
    const { orderId } = await reducedToLimit();
    const order = await readOrder(orderId);
    const request = await createOrderChangeRequest({ orderId, expectedRevision: order.revision, expectedWorkOrderVersion: order.workOrderVersion, type: 'MODIFY', reason: '客户减量',
      modifyKind: 'QTY', items: [{ operation: 'UPDATE', itemId: order.items[0]!.id, quantity: 200 }] }, sales);
    await expect(previewOrderChangeRequestPricing(request.id, admin)).rejects.toThrow(/^减免会使工单合计低于加工费，减免合计最多 \d+\.\d{2} 元，请调整减免金额后重试$/);
  });
});

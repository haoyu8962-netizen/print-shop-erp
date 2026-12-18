import { randomUUID } from 'node:crypto';
import Decimal from 'decimal.js';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { Role } from '@/generated/prisma/enums';
import { db } from '@/lib/db';
import { OrderQuoteChangedError, setOrderSfCollect, submitOrder } from '@/lib/order';
import { adminFeeRows, feeEditorCommand, feeEditorTotal } from '../admin-fee-draft';
import { rejectFactoryOrder } from '../admin-workflow';
import { deleteOrderManualCharge, saveOrderManualCharge } from '../commercial-details';
import { finalizeOrderPricing, previewOrderPricingReview } from '../pricing-review';
import { createExternalDraft, createFixtureUser, disposableDatabase, submitWithLatestQuote, type FixtureActor } from './fixtures/external-order';

vi.mock('server-only', () => ({}));
vi.mock('@/lib/notification/dispatch', () => ({ dispatchNotification: vi.fn(), enqueueNotificationInTransaction: vi.fn() }));

const postgres = disposableDatabase ? describe : describe.skip;
const prefix = `resubmit_fee_${randomUUID().replaceAll('-', '').slice(0, 16)}`;

// 每个用例都走完建单、驳回到重提的真实事务，单独放宽时限。
postgres.sequential('驳回重提保留整单收费 · 真实数据库', { timeout: 30_000 }, () => {
  let admin: FixtureActor;
  let sales: FixtureActor;

  beforeAll(async () => {
    admin = await createFixtureUser(`${prefix}_admin`, Role.ADMIN, '重提收费管理员');
    sales = await createFixtureUser(`${prefix}_sales`, Role.SALES, '重提收费销售');
  });

  async function addCharge(orderId: string, amount: string, chargeId: string | null = null) {
    const { priceRevision } = await db.order.findUniqueOrThrow({ where: { id: orderId } });
    const adjustment = amount.startsWith('-');
    return saveOrderManualCharge({ orderId, chargeId, expectedPriceRevision: priceRevision, categoryCode: adjustment ? 'APPROVED_ADJUSTMENT' : 'OTHER_PACKAGING_FEE',
      description: adjustment ? '客户减免' : '特殊包装', amount, reason: '管理员核定', approvalReference: adjustment ? '审批单 1' : null }, admin);
  }
  const reject = (orderId: string) => rejectFactoryOrder({ orderId, reasonCode: 'DESIGN_ERROR', reasonNote: '设计图需调整', affectedFigs: [1], idempotencyKey: randomUUID() }, admin);

  /** 2,200 个、每袋 10 个：加工、入袋和纸箱合计 403 元，快递费待核。 */
  async function submittedOrder() {
    const orderId = await createExternalDraft(sales, { quantity: 2200, unitsPerBag: 10 });
    expect((await submitWithLatestQuote(orderId, sales)).offered).toMatchObject({ total: '403.00', completeness: 'EXCLUDES_MANUAL_ITEMS' });
    return orderId;
  }
  /** 明细逐行相加，并与工单合计、报价和当前核价记录对照。 */
  async function amounts(orderId: string) {
    const order = await db.order.findUniqueOrThrow({ where: { id: orderId }, include: { items: true, packagingGroups: true, customerCharges: true, quotedPricingRevision: true } });
    const lines = [...order.items.map(item => item.subtotal), ...order.packagingGroups.map(group => group.subtotal), ...order.customerCharges.map(charge => charge.amount ?? 0)];
    const snapshot = order.quotedPricingRevision!.snapshot as { order: { totalAmount: string; quotedFee: string } };
    return { status: order.status, pricingStatus: order.pricingStatus, total: order.totalAmount.toFixed(2), quoted: order.quotedFee?.toFixed(2),
      details: lines.reduce<Decimal>((sum, value) => sum.plus(value.toString()), new Decimal(0)).toFixed(2),
      snapshot: [new Decimal(snapshot.order.totalAmount).toFixed(2), new Decimal(snapshot.order.quotedFee).toFixed(2)] };
  }

  it('改到付后重提，附加费计入待确认金额、报价与合计，并可安排生产', async () => {
    const orderId = await submittedOrder();
    expect((await addCharge(orderId, '30.00')).totalAmount).toBe('433.00');
    await reject(orderId);
    await setOrderSfCollect(orderId, true, sales);
    expect((await submitWithLatestQuote(orderId, sales)).offered).toMatchObject({ total: '433.00', completeness: 'COMPLETE' });
    expect(await amounts(orderId)).toEqual({ status: 'CONFIRMED', pricingStatus: 'AUTO_CONFIRMED', total: '433.00', quoted: '433.00', details: '433.00', snapshot: ['433.00', '433.00'] });
    expect((await db.order.findUniqueOrThrow({ where: { id: orderId } })).confirmedFee?.toFixed(2)).toBe('433.00');
  });

  it('保留寄付重提后，编辑全部收费的试算与保存一致，核定运费后可安排生产', async () => {
    const orderId = await submittedOrder();
    await addCharge(orderId, '30.00');
    await reject(orderId);
    expect((await submitWithLatestQuote(orderId, sales)).offered).toMatchObject({ total: '433.00', completeness: 'EXCLUDES_MANUAL_ITEMS' });
    expect(await amounts(orderId)).toEqual({ status: 'PENDING_FACTORY', pricingStatus: 'PENDING_ADMIN_CONFIRMATION', total: '433.00', quoted: '433.00', details: '433.00', snapshot: ['433.00', '433.00'] });
    const preview = await previewOrderPricingReview(orderId, admin, new Date(), true);
    const values = { [`${preview.shipments[0]!.shipmentId}:shipping`]: '12.00' };
    expect(feeEditorTotal(preview, adminFeeRows(preview), values)).toBe('445.00');
    await finalizeOrderPricing(feeEditorCommand(preview, values, '核定快递费'), admin);
    expect(await amounts(orderId)).toMatchObject({ status: 'CONFIRMED', total: '445.00', details: '445.00' });
  });

  it('减免按负数计入；已移除的收费不再计入', async () => {
    const orderId = await submittedOrder();
    const removed = await addCharge(orderId, '30.00');
    await deleteOrderManualCharge({ orderId, chargeId: removed.chargeId, expectedPriceRevision: removed.priceRevision, reason: '不再收取' }, admin);
    await addCharge(orderId, '50.00');
    await addCharge(orderId, '-20.00');
    await reject(orderId);
    await setOrderSfCollect(orderId, true, sales);
    expect((await submitWithLatestQuote(orderId, sales)).offered.total).toBe('433.00');
    expect(await amounts(orderId)).toMatchObject({ status: 'CONFIRMED', total: '433.00', details: '433.00' });
  });

  it('销售看过报价后收费又改动，须按新金额重新确认', async () => {
    const orderId = await submittedOrder();
    const charge = await addCharge(orderId, '30.00');
    await reject(orderId);
    const first = await submitOrder(orderId, sales, new Date(), 'expired').then(
      () => { throw new Error('过期报价不应提交成功'); },
      (error: unknown) => { if (error instanceof OrderQuoteChangedError) return error; throw error; },
    );
    expect(first.quotedFee).toBe('433.00');
    expect(first.latestFees).toMatchObject({ quote: { quoteToken: first.quoteToken, knownTotal: '403.00' }, otherCharges: { amount: '30.00', pending: false } });
    await addCharge(orderId, '45.00', charge.chargeId);
    await expect(submitOrder(orderId, sales, new Date(), first.quoteToken)).rejects.toMatchObject({ name: 'OrderQuoteChangedError', quotedFee: '448.00' });
    expect((await db.order.findUniqueOrThrow({ where: { id: orderId } })).status).toBe('REJECTED');
  });
});

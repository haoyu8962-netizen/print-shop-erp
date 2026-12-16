import { randomUUID } from 'node:crypto';
import Decimal from 'decimal.js';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { Role } from '@/generated/prisma/enums';
import { db } from '@/lib/db';
import { addOrderShipment } from '../add-shipment';
import type { AddOrderShipmentInput } from '../add-shipment-schema';
import { adminFeeRows, feeEditorCommand } from '../admin-fee-draft';
import { finalizeOrderPricing, previewOrderPricingReview } from '../pricing-review';
import { createExternalDraft, createFixtureUser, disposableDatabase, submitWithLatestQuote, type FixtureActor } from './fixtures/external-order';

vi.mock('server-only', () => ({}));
vi.mock('@/lib/notification/dispatch', () => ({ dispatchNotification: vi.fn(), enqueueNotificationInTransaction: vi.fn() }));

const postgres = disposableDatabase ? describe : describe.skip;
const prefix = `shipment_freight_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
let admin: FixtureActor;
let sales: FixtureActor;

beforeAll(async () => {
  if (!disposableDatabase) return;
  admin = await createFixtureUser(`${prefix}_admin`, Role.ADMIN, '分货运费管理员');
  sales = await createFixtureUser(`${prefix}_sales`, Role.SALES, '分货运费销售');
});

async function submittedOrder(quantity: number) {
  const orderId = await createExternalDraft(sales, { quantity, unitsPerBag: 10 });
  await submitWithLatestQuote(orderId, sales);
  return orderId;
}

/** 从指定地址分货：预览后沿用同一凭证保存，返回预览。 */
async function split(orderId: string, sourceSequence: number, quantity: number, overrides: Partial<AddOrderShipmentInput> = {}, actor = admin) {
  const order = await db.order.findUniqueOrThrow({ where: { id: orderId }, include: { items: true, shipments: true } });
  const input: AddOrderShipmentInput = {
    orderId, sourceShipmentId: order.shipments.find((shipment) => shipment.sequence === sourceSequence)!.id,
    expectedRevision: order.revision, expectedEditVersion: order.editVersion,
    expectedWorkOrderVersion: order.workOrderVersion, expectedPriceRevision: order.priceRevision,
    receiverName: '分货收件人', receiverPhone: '13900139000', receiverAddress: '广东省广州市测试路2号', destinationProvince: '广东',
    lines: [{ orderItemId: order.items[0]!.id, quantity }], ...overrides,
  };
  const preview = (await addOrderShipment(input, actor, 'preview'))!;
  await addOrderShipment({ ...input, previewToken: preview.token }, actor, 'save');
  return preview;
}

/** 各地址的件数、快递费、纸箱费，以及合计与明细逐行相加的结果。 */
async function facts(orderId: string) {
  const order = await db.order.findUniqueOrThrow({ where: { id: orderId }, include: {
    items: true, packagingGroups: true, customerCharges: { include: { category: true } },
    shipments: { orderBy: { sequence: 'asc' }, include: { lines: true } },
  } });
  const fee = (shipmentId: string, code: string) => {
    const charge = order.customerCharges.find((row) => row.shipmentId === shipmentId && row.category.code === code)!;
    return charge.amount === null ? charge.status : charge.amount.toFixed(2);
  };
  const details = [...order.items.map((row) => row.subtotal), ...order.packagingGroups.map((row) => row.subtotal), ...order.customerCharges.map((row) => row.amount ?? 0)]
    .reduce<Decimal>((sum, value) => sum.plus(value.toString()), new Decimal(0)).toFixed(2);
  return {
    shipments: order.shipments.map((shipment) => ({
      quantity: shipment.lines.reduce((sum, line) => sum + line.quantity, 0),
      shipping: fee(shipment.id, 'SHIPPING_FEE'), carton: fee(shipment.id, 'PACKING_MATERIAL'),
    })),
    total: order.totalAmount.toFixed(2), details,
    processing: order.processingAmount.toFixed(2),
  };
}

// 每个用例都走完建单、提交与两次分货的真实事务，单独放宽时限。
postgres.sequential('多地址再次分货按整单计费 · 真实数据库', { timeout: 60_000 }, () => {
  it.each([
    ['次地址', 2, [500, 250, 250]],
    ['首地址', 1, [250, 500, 250]],
  ] as const)('1,000 件分成两票后再从%s分出 250 件，整单纸箱费仍为 3 元', async (_name, sourceSequence, quantities) => {
    const orderId = await submittedOrder(1000);
    await split(orderId, 1, 500);
    const preview = await split(orderId, sourceSequence, 250);
    const result = await facts(orderId);
    // 广东寄付：500 件按 3 kg 计 5.80 元，250 件按 2 kg 计 4.30 元。
    expect(result.shipments).toEqual(quantities.map((quantity, index) => ({
      quantity, shipping: quantity === 500 ? '5.80' : '4.30', carton: index === 0 ? '3.00' : '0.00',
    })));
    expect(result.total).toBe(result.details);
    expect(preview.newTotal).toBe(result.total);
    expect(preview.delta).toBe('2.80');
    expect(preview.charges.map((row) => row.sequence)).toEqual([sourceSequence, 3]);
  });

  it('2,200 件再次分货时，次地址不重复计纸箱费，两票快递费均待核', async () => {
    const orderId = await submittedOrder(2200);
    await split(orderId, 1, 1100);
    const before = await facts(orderId);
    const preview = await split(orderId, 2, 550);
    const result = await facts(orderId);
    expect(result.shipments).toEqual([
      { quantity: 1100, shipping: 'PENDING_AMOUNT', carton: '7.00' },
      { quantity: 550, shipping: 'PENDING_AMOUNT', carton: '0.00' },
      { quantity: 550, shipping: 'PENDING_AMOUNT', carton: '0.00' },
    ]);
    expect(result.total).toBe(before.total);
    expect(result.total).toBe(result.details);
    expect(preview).toMatchObject({ delta: '0.00', charges: [
      { sequence: 2, shippingFee: null, packingMaterialFee: '0.00' },
      { sequence: 3, shippingFee: null, packingMaterialFee: '0.00' },
    ] });
  });

  it('首地址已核定的费用在从它再次分货后保留，其他地址不重新计价', async () => {
    const orderId = await submittedOrder(1000);
    await split(orderId, 1, 500);
    const review = await previewOrderPricingReview(orderId, admin, new Date(), true);
    const first = review.shipments[0]!.shipmentId;
    const values = { [`${first}:shipping`]: '6.50', [`${first}:packaging`]: '4.00' };
    expect(adminFeeRows(review).filter((row) => row.key in values)).toHaveLength(2);
    await finalizeOrderPricing(feeEditorCommand(review, values, '按实际装箱核定'), admin);
    await split(orderId, 1, 250);
    const result = await facts(orderId);
    expect(result.shipments).toEqual([
      { quantity: 250, shipping: '6.50', carton: '4.00' },
      { quantity: 500, shipping: '5.80', carton: '0.00' },
      { quantity: 250, shipping: '4.30', carton: '0.00' },
    ]);
    expect(result.total).toBe(result.details);
  });
});

import { randomUUID } from 'node:crypto';
import Decimal from 'decimal.js';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { Role } from '@/generated/prisma/enums';
import { db } from '@/lib/db';
import { shipOrder } from '@/lib/order';
import { adminFeeRows, feeEditorCommand } from '../admin-fee-draft';
import { finalizeOrderPricing, previewOrderPricingReview } from '../pricing-review';
import { registerShipment } from '../shipment-registration';
import { createFixtureUser, createSampleShipmentDraft, disposableDatabase, submitWithLatestQuote, type FixtureActor } from './fixtures/external-order';

vi.mock('server-only', () => ({}));
vi.mock('@/lib/notification/dispatch', () => ({ dispatchNotification: vi.fn(), enqueueNotificationInTransaction: vi.fn() }));

const postgres = disposableDatabase ? describe : describe.skip;
const prefix = `confirmed_charges_${randomUUID().replaceAll('-', '').slice(0, 12)}`;

postgres.sequential('发货沿用管理员核定的快递费和纸箱费 · 真实数据库', { timeout: 60_000 }, () => {
  let admin: FixtureActor;
  let sales: FixtureActor;

  beforeAll(async () => {
    admin = await createFixtureUser(`${prefix}_admin`, Role.ADMIN, '发货核价管理员');
    sales = await createFixtureUser(`${prefix}_sales`, Role.SALES, '发货核价销售');
  });

  async function sample(options: { isSfCollect?: boolean } = {}) {
    const orderId = await createSampleShipmentDraft(sales, options.isSfCollect ?? false);
    await submitWithLatestQuote(orderId, sales);
    return orderId;
  }
  /** 在全部收费编辑器中按差额调整两项收费。 */
  async function adjust(orderId: string, deltas: { shipping?: string; packaging?: string }) {
    const review = await previewOrderPricingReview(orderId, admin, new Date(), true);
    const rows = adminFeeRows(review);
    const values = Object.fromEntries(Object.entries(deltas).map(([kind, delta]) => {
      const field = rows.find((row) => row.key.endsWith(`:${kind}`))!.fields[0]!;
      return [field.key, new Decimal(field.value).plus(delta).toFixed(2)];
    }));
    await finalizeOrderPricing(feeEditorCommand(review, values, '客户协商运费分项'), admin);
  }
  async function facts(orderId: string) {
    const order = await db.order.findUniqueOrThrow({ where: { id: orderId }, include: { customerCharges: { include: { category: true }, orderBy: { businessKey: 'asc' } } } });
    return {
      status: order.status, total: order.totalAmount.toFixed(2), confirmed: order.confirmedFee?.toFixed(2) ?? null, settled: order.settledFee?.toFixed(2) ?? null,
      charges: order.customerCharges.map((row) => ({ key: row.businessKey, amount: row.amount?.toFixed(2) ?? null, reason: row.overrideReason, status: row.status })),
    };
  }
  async function register(orderId: string) {
    const order = await db.order.findUniqueOrThrow({ where: { id: orderId }, include: { shipments: true } });
    const shipment = order.shipments[0]!;
    return registerShipment({ orderId, shipmentId: shipment.id, expectedVersion: shipment.registrationVersion, expectedRevision: order.revision, expectedEditVersion: order.editVersion,
      expectedWorkOrderVersion: order.workOrderVersion, expectedPriceRevision: order.priceRevision, idempotencyKey: randomUUID(),
      trackingNo: 'ZT-CONFIRMED-1', carrierCode: order.isSfCollect ? 'SF' : 'ZTO', carrierName: '', confirm: true }, admin);
  }
  async function shipWhole(orderId: string, facts: { weightKg?: string; destinationProvince?: string; shippingFee?: string; customerChargeOverrideReason?: string }) {
    const order = await db.order.findUniqueOrThrow({ where: { id: orderId }, include: { shipments: true } });
    return shipOrder(orderId, admin, { expectedRevision: order.revision, expectedEditVersion: order.editVersion, expectedWorkOrderVersion: order.workOrderVersion, expectedPriceRevision: order.priceRevision,
      idempotencyKey: randomUUID(), trackingNo: 'ZT-WHOLE-1', shipments: order.shipments.map((shipment) => ({ shipmentId: shipment.id, trackingNo: 'ZT-WHOLE-1', ...facts })) });
  }

  it.each([
    ['快递费减 0.50、纸箱费加 0.50', { shipping: '-0.50', packaging: '0.50' }],
    ['快递费加 1.00、纸箱费减 1.00', { shipping: '1.00', packaging: '-1.00' }],
  ])('%s，最后一票发货后两项都保持核定金额和依据', async (_name, deltas) => {
    const orderId = await sample();
    const quoted = await facts(orderId);
    await adjust(orderId, deltas);
    const confirmed = await facts(orderId);
    expect(confirmed.total).toBe(quoted.total);
    expect(confirmed.charges.map((row) => row.amount)).not.toEqual(quoted.charges.map((row) => row.amount));

    await register(orderId);
    const shipped = await facts(orderId);
    expect(shipped.charges).toEqual(confirmed.charges.map((row) => ({ ...row, status: 'FINAL' })));
    expect(shipped).toMatchObject({ total: confirmed.total, confirmed: confirmed.total, settled: confirmed.total });
    const revision = await db.orderPricingRevision.findFirstOrThrow({ where: { orderId, source: 'SHIPMENT_CHARGES_FINALIZED' } });
    const audited = (revision.snapshot as { customerCharges: { businessKey: string; amount: string }[] }).customerCharges;
    expect(Object.fromEntries(audited.map((row) => [row.businessKey, new Decimal(row.amount).toFixed(2)]))).toEqual(Object.fromEntries(confirmed.charges.map((row) => [row.key, row.amount])));
  });

  it('只核定一项时，另一项仍按原价目计价，发货不要求重新核价', async () => {
    const orderId = await sample();
    await adjust(orderId, { shipping: '3.20' });
    const confirmed = await facts(orderId);
    await register(orderId);
    expect((await facts(orderId)).charges).toEqual(confirmed.charges.map((row) => ({ ...row, status: 'FINAL' })));
  });

  it('到付寄样单核定过纸箱费，发货后保持原金额，快递费仍免收', async () => {
    const orderId = await sample({ isSfCollect: true });
    await adjust(orderId, { packaging: '2.00' });
    const confirmed = await facts(orderId);
    await register(orderId);
    const shipped = await facts(orderId);
    expect(shipped.total).toBe(confirmed.total);
    expect(shipped.charges.map((row) => [row.amount, row.status])).toEqual(confirmed.charges.map((row) => [row.amount, row.key.endsWith('SHIPPING_FEE') ? 'WAIVED' : 'FINAL']));
  });

  it.each([
    ['计费重量', { weightKg: '9' }],
    ['收件省份', { destinationProvince: '新疆' }],
  ])('整单发货时改了%s，核定过的快递费须重新核价，工单保持原样', async (_name, changed) => {
    const orderId = await sample();
    await adjust(orderId, { shipping: '-0.50', packaging: '0.50' });
    const confirmed = await facts(orderId);
    await expect(shipWhole(orderId, changed)).rejects.toThrow('地址 1 的计费重量或省份与核定快递费时不同，请先在“更正物流费用”中重新核价，再登记发货');
    expect(await facts(orderId)).toEqual(confirmed);
  });

  it('整单发货时填写实际快递费和依据，按新金额保存，核定过的纸箱费不变', async () => {
    const orderId = await sample();
    await adjust(orderId, { shipping: '-0.50', packaging: '0.50' });
    const confirmed = await facts(orderId);
    await shipWhole(orderId, { weightKg: '9', shippingFee: '20.00', customerChargeOverrideReason: '超重实收' });
    const shipped = await facts(orderId);
    expect(Object.fromEntries(shipped.charges.map((row) => [row.key, [row.amount, row.reason]]))).toEqual({
      'SHIPMENT:1:PACKING_MATERIAL': [confirmed.charges.find((row) => row.key.endsWith('PACKING_MATERIAL'))!.amount, '客户协商运费分项'],
      'SHIPMENT:1:SHIPPING_FEE': ['20.00', '超重实收'],
    });
  });
});

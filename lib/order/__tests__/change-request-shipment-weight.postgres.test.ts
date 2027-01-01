import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { Role } from '@/generated/prisma/enums';
import { db } from '@/lib/db';
import { previewOrderChangeRequestPricing } from '../change-request';
import { formatOrderLogChanges } from '../log-format';
import { agreePrices, amountDifferences, chargeOf, createSubmittedOrder, NO_DIFFERENCE, previewAndApprove, readPricedOrder, registerWeights, requestChange, resolvePendingCharges } from './fixtures/change-request-pricing';
import { createFixtureUser, disposableDatabase, type FixtureActor } from './fixtures/external-order';

vi.mock('server-only', () => ({}));
vi.mock('@/lib/notification/dispatch', () => ({ dispatchNotification: vi.fn(), enqueueNotificationInTransaction: vi.fn() }));

const postgres = disposableDatabase ? describe : describe.skip;
const prefix = `change_weight_${randomUUID().replaceAll('-', '').slice(0, 12)}`;

postgres.sequential('修改数量后的登记重量 · 真实数据库', { timeout: 60_000 }, () => {
  let admin: FixtureActor;
  let sales: FixtureActor;

  beforeAll(async () => {
    admin = await createFixtureUser(`${prefix}_admin`, Role.ADMIN, '改单重量管理员');
    sales = await createFixtureUser(`${prefix}_sales`, Role.SALES, '改单重量销售');
  });

  const approvalLog = (orderId: string) => db.orderLog.findFirstOrThrow({ where: { orderId, action: 'CHANGE_REQUEST_APPROVED' }, orderBy: { createdAt: 'desc' } });

  it.each([
    [500, '3', 2000],
    [2000, '12', 300],
  ])('数量从 %i（登记 %s kg）改为 %i 时，运费与没有登记重量的同款工单一致', async (before, weight, after) => {
    const [orderId, plainId] = [await createSubmittedOrder(sales, { quantities: [before], unitsPerBag: 10, packaging: 'SINGLE_STYLE' }),
      await createSubmittedOrder(sales, { quantities: [before], unitsPerBag: 10, packaging: 'SINGLE_STYLE' })];
    await registerWeights(orderId, admin, [weight]);
    const registered = await readPricedOrder(orderId);
    expect(registered.shipments[0]!.weightKg?.toString()).toBe(weight);

    const { preview } = await previewAndApprove((await requestChange(orderId, sales, [{ index: 0, quantity: after }])).id, admin);
    await previewAndApprove((await requestChange(plainId, sales, [{ index: 0, quantity: after }])).id, admin);
    const [order, plain] = [await readPricedOrder(orderId), await readPricedOrder(plainId)];

    expect(chargeOf(order, 1, 'SHIPPING_FEE').amount?.toFixed(2)).toBe(chargeOf(plain, 1, 'SHIPPING_FEE').amount?.toFixed(2));
    expect(order.totalAmount.toFixed(2)).toBe(plain.totalAmount.toFixed(2));
    expect(preview.newTotal).toBe(order.totalAmount.toFixed(2));
    expect(order.shipments[0]!.weightKg).toBeNull();
    expect(amountDifferences(order)).toEqual(NO_DIFFERENCE);
    expect(preview.clearedWeights).toEqual([{ shipmentId: order.shipments[0]!.id, shipmentSequence: 1, weightKg: weight }]);
    const log = await approvalLog(orderId);
    expect(log.changedFields).toMatchObject({ shipments: [{ shipmentId: order.shipments[0]!.id, sequence: 1, before: { weightKg: weight }, after: { weightKg: null } }] });
    expect(formatOrderLogChanges(log.changedFields)).toContainEqual({ field: 'shipments.1.weightKg', label: '地址 1 计费重量（kg）', before: weight, after: '—' });
  });

  it('只有分货数量变化的地址清空登记重量，其他地址的重量和运费不变', async () => {
    const orderId = await createSubmittedOrder(sales, { quantities: [1000], secondShipment: [300], unitsPerBag: 10, packaging: 'SINGLE_STYLE' });
    await registerWeights(orderId, admin, ['7', '6']);
    const before = await readPricedOrder(orderId);
    const { preview } = await previewAndApprove((await requestChange(orderId, sales, [{ index: 0, quantity: 1200 }])).id, admin);
    const after = await readPricedOrder(orderId);

    expect(after.shipments.map((shipment) => shipment.weightKg?.toString() ?? null)).toEqual([null, '6']);
    expect(chargeOf(after, 2, 'SHIPPING_FEE').amount?.toFixed(2)).toBe(chargeOf(before, 2, 'SHIPPING_FEE').amount?.toFixed(2));
    expect(preview.clearedWeights.map((row) => row.shipmentSequence)).toEqual([1]);
    expect(amountDifferences(after)).toEqual(NO_DIFFERENCE);
  });

  it('装盒工单已登记重量后改数量，运费转为由审核人填写', async () => {
    const orderId = await createSubmittedOrder(sales, { quantities: [600], unitsPerBag: 6, packaging: 'BOX_RED_CARD' });
    await agreePrices(orderId, admin, { shipping: { 0: '20.00' } });
    await registerWeights(orderId, admin, ['20']);
    const request = await requestChange(orderId, sales, [{ index: 0, quantity: 900 }]);
    const preview = await previewOrderChangeRequestPricing(request.id, admin);
    expect(preview).toMatchObject({ complete: false, newTotal: null, pendingCharges: [{ businessKey: 'SHIPMENT:1:SHIPPING_FEE', amount: null }] });

    await previewAndApprove(request.id, admin, resolvePendingCharges(preview, { 'SHIPMENT:1:SHIPPING_FEE': '45.00' }));
    const order = await readPricedOrder(orderId);
    expect(chargeOf(order, 1, 'SHIPPING_FEE')).toMatchObject({ overrideReason: '承运商报价' });
    expect(chargeOf(order, 1, 'SHIPPING_FEE').amount?.toFixed(2)).toBe('45.00');
    expect(order.shipments[0]!.weightKg).toBeNull();
    expect(amountDifferences(order)).toEqual(NO_DIFFERENCE);
  });

  it('只改每袋数量时保留登记重量', async () => {
    const orderId = await createSubmittedOrder(sales, { quantities: [1000], unitsPerBag: 10, packaging: 'SINGLE_STYLE' });
    await registerWeights(orderId, admin, ['7']);
    const { preview } = await previewAndApprove((await requestChange(orderId, sales, [{ index: 0, pack: 5 }])).id, admin);
    expect((await readPricedOrder(orderId)).shipments[0]!.weightKg?.toString()).toBe('7');
    expect(preview.clearedWeights).toEqual([]);
    expect((await approvalLog(orderId)).changedFields).not.toHaveProperty('shipments');
  });
});

import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { Role } from '@/generated/prisma/enums';
import { db } from '@/lib/db';
import { editAdminOrder } from '../admin-edit';
import { adminOrderEditSchema } from '../admin-edit-schema';
import {
  AGREED_REASON, agreePrices, amountDifferences, createSubmittedOrder, NO_DIFFERENCE, previewAndApprove, readPricedOrder, requestChange,
  type PricedOrder,
} from './fixtures/change-request-pricing';
import { createFixtureUser, disposableDatabase, type FixtureActor } from './fixtures/external-order';

vi.mock('server-only', () => ({}));
vi.mock('@/lib/notification/dispatch', () => ({ dispatchNotification: vi.fn(), enqueueNotificationInTransaction: vi.fn() }));

const postgres = disposableDatabase ? describe : describe.skip;
const prefix = `change_price_${randomUUID().replaceAll('-', '').slice(0, 12)}`;

/** 批准前后金额不同的款式、包装组和收费，应与预览列出的完全一致。 */
function storedAmountChanges(before: PricedOrder, after: PricedOrder) {
  const amounts = (order: PricedOrder) => new Map<string, string>([
    ...order.items.map((row) => [row.id, row.subtotal.toFixed(2)] as const),
    ...order.packagingGroups.map((row) => [row.id, row.subtotal.toFixed(2)] as const),
    ...order.customerCharges.map((row) => [row.businessKey, row.amount?.toFixed(2) ?? ''] as const),
  ]);
  const next = amounts(after);
  return [...amounts(before)].flatMap(([key, amount]) => next.get(key) === amount ? [] : [[key, amount, next.get(key)]]).sort();
}

postgres.sequential('修改后的核定单价与包装价 · 真实数据库', { timeout: 60_000 }, () => {
  let admin: FixtureActor;
  let sales: FixtureActor;

  beforeAll(async () => {
    admin = await createFixtureUser(`${prefix}_admin`, Role.ADMIN, '改单协议价管理员');
    sales = await createFixtureUser(`${prefix}_sales`, Role.SALES, '改单协议价销售');
  });

  /** 批准一次修改，并核对预览总额、写入总额和分项合计一致。 */
  async function change(orderId: string, changes: Parameters<typeof requestChange>[2]) {
    const before = await readPricedOrder(orderId);
    const request = await requestChange(orderId, sales, changes);
    const { preview } = await previewAndApprove(request.id, admin);
    const after = await readPricedOrder(orderId);
    expect(after.totalAmount.toFixed(2)).toBe(preview.newTotal);
    expect(amountDifferences(after)).toEqual(NO_DIFFERENCE);
    const expectChangesListed = () => expect(preview.amountChanges.map((row) => [row.key, row.before, row.after]).sort()).toEqual(storedAmountChanges(before, after));
    return { before, after, preview, expectChangesListed };
  }

  it('只改一款时，其他款式的协议单价和包装组核定价保持不变', async () => {
    const orderId = await createSubmittedOrder(sales, { quantities: [1000, 500], unitsPerBag: 10, packaging: 'EACH' });
    await agreePrices(orderId, admin, { items: { 0: '0.1000' }, packaging: { 0: '0.5000' } });
    const { before, after, preview, expectChangesListed } = await change(orderId, [{ index: 1, quantity: 600 }]);

    expect(after.items[0]).toMatchObject({ priceOverrideReason: AGREED_REASON, pricingSnapshot: before.items[0]!.pricingSnapshot });
    expect(after.items[0]!.unitPrice.toFixed(4)).toBe('0.1000');
    expect(after.items[0]!.subtotal.toFixed(2)).toBe('100.00');
    expect(after.packagingGroups[0]!.subtotal.toFixed(2)).toBe('50.00');
    expect(after.packagingGroups[0]!.priceOverrideReason).toBe(AGREED_REASON);
    expect(after.pricingStatus).toBe('ADMIN_CONFIRMED');
    expect(after.confirmedFee?.toFixed(2)).toBe(preview.newTotal);
    expectChangesListed();
  });

  it('连续两次修改后，没有改动的款式仍保持协议价', async () => {
    const orderId = await createSubmittedOrder(sales, { quantities: [1000, 500], unitsPerBag: 10, packaging: 'EACH' });
    await agreePrices(orderId, admin, { items: { 0: '0.1000' }, packaging: { 0: '0.5000' } });
    await change(orderId, [{ index: 1, quantity: 600 }]);
    const { after, expectChangesListed } = await change(orderId, [{ index: 1, quantity: 700 }]);
    expect(after.items[0]!.subtotal.toFixed(2)).toBe('100.00');
    expect(after.packagingGroups[0]!.subtotal.toFixed(2)).toBe('50.00');
    expectChangesListed();
  });

  it('被改款式重新报价，预览列出原核定金额、依据和新金额', async () => {
    const orderId = await createSubmittedOrder(sales, { quantities: [1000, 500], unitsPerBag: 10, packaging: 'EACH' });
    await agreePrices(orderId, admin, { items: { 0: '0.1000', 1: '0.2000' }, packaging: { 0: '0.5000' } });
    const { before, after, preview, expectChangesListed } = await change(orderId, [{ index: 0, quantity: 1100 }]);

    expect(after.items[0]!.priceOverrideReason).toBeNull();
    expect(after.items[1]!.priceOverrideReason).toBe(AGREED_REASON);
    expect(preview.amountChanges).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'ITEM', key: before.items[0]!.id, before: '100.00', after: after.items[0]!.subtotal.toFixed(2), confirmed: true, reason: AGREED_REASON }),
      expect.objectContaining({ kind: 'PACKAGING', key: before.packagingGroups[0]!.id, before: '50.00', after: after.packagingGroups[0]!.subtotal.toFixed(2), confirmed: true, reason: AGREED_REASON }),
    ]));
    expectChangesListed();
  });

  /** 改为 1,100 个后，款式小计仍为 187.00 元、包装小计仍为 11.00 元，但单价和固定费用都变了。 */
  const SAME_SUBTOTAL = [
    { kind: 'ITEM', before: '187.00', after: '187.00', confirmed: true, reason: AGREED_REASON,
      rates: { before: { unitPrice: '0.1870', fixedFee: '0.00' }, after: { unitPrice: '0.1300', fixedFee: '44.00' } } },
    { kind: 'PACKAGING', before: '11.00', after: '11.00', confirmed: true, reason: AGREED_REASON,
      rates: { before: { unitPrice: '0.1100', fixedFee: null }, after: { unitPrice: '0.1000', fixedFee: null } } },
  ].map((row) => expect.objectContaining(row));

  it('核定单价或固定费用被替换而小计相同时，申请预览和直接编辑都要列出', async () => {
    const orderId = await createSubmittedOrder(sales, { quantities: [1000], unitsPerBag: 10, packaging: 'SINGLE_STYLE' });
    await agreePrices(orderId, admin, { items: { 0: '0.1870' }, packaging: { 0: '0.1100' } });
    const order = await readPricedOrder(orderId);
    const direct = await editAdminOrder(adminOrderEditSchema.parse({
      orderId, requestId: randomUUID(), expectedRevision: order.revision, expectedWorkOrderVersion: order.workOrderVersion,
      fields: { expectedEditVersion: String(order.editVersion) }, items: [{ operation: 'UPDATE', itemId: order.items[0]!.id, quantity: 1100 }], pendingChargeResolutions: [],
    }), admin, 'preview');
    expect(direct!.amountChanges).toEqual(expect.arrayContaining(SAME_SUBTOTAL));

    const { after, preview } = await change(orderId, [{ index: 0, quantity: 1100 }]);
    expect(preview.amountChanges).toEqual(expect.arrayContaining(SAME_SUBTOTAL));
    expect([after.items[0]!.unitPrice.toFixed(4), after.items[0]!.fixedFee.toFixed(2), after.packagingGroups[0]!.unitPrice.toFixed(4)]).toEqual(['0.1300', '44.00', '0.1000']);
  });

  it('混装组内任一款数量变化时整组重新报价，组内没有改动的款式保留协议价', async () => {
    const orderId = await createSubmittedOrder(sales, { quantities: [1000, 1000], unitsPerBag: 5, packaging: 'MIXED_STYLE' });
    await agreePrices(orderId, admin, { items: { 0: '0.1000', 1: '0.2000' }, packaging: { 0: '0.5000' } });
    const { before, after, preview, expectChangesListed } = await change(orderId, [{ index: 0, quantity: 800, pack: 4 }]);
    expect(preview.amountChanges).toEqual(expect.arrayContaining([expect.objectContaining({ kind: 'PACKAGING', key: before.packagingGroups[0]!.id, confirmed: true })]));
    expect(after.packagingGroups[0]!.priceOverrideReason).toBeNull();
    expect(after.items[1]!.priceOverrideReason).toBe(AGREED_REASON);
    expectChangesListed();
  });

  it('只改名称的款式随其他款一起提交时保留协议价', async () => {
    const orderId = await createSubmittedOrder(sales, { quantities: [1000, 500], unitsPerBag: 10, packaging: 'EACH' });
    await agreePrices(orderId, admin, { items: { 0: '0.1000' } });
    const { after, expectChangesListed } = await change(orderId, [{ index: 0, name: '新款名' }, { index: 1, quantity: 600 }]);
    expect(after.items[0]).toMatchObject({ name: '新款名', priceOverrideReason: AGREED_REASON });
    expect(after.items[0]!.subtotal.toFixed(2)).toBe('100.00');
    expectChangesListed();
  });

  it('核定记录与当前金额对不上的款式不沿用，按现行价重新报价并列出变化', async () => {
    const orderId = await createSubmittedOrder(sales, { quantities: [1000, 500], unitsPerBag: 10, packaging: 'EACH' });
    await agreePrices(orderId, admin, { items: { 0: '0.1000' } });
    const order = await readPricedOrder(orderId);
    await db.orderItem.update({ where: { id: order.items[0]!.id }, data: { priceOverrideReason: '另一条依据' } });
    const { preview, expectChangesListed } = await change(orderId, [{ index: 1, quantity: 600 }]);
    expect(preview.amountChanges).toEqual(expect.arrayContaining([
      expect.objectContaining({ key: order.items[0]!.id, before: '100.00', confirmed: false }),
    ]));
    expectChangesListed();
  });

  it('管理员直接编辑工单时同样保留其他款协议价，预览列出金额变化', async () => {
    const orderId = await createSubmittedOrder(sales, { quantities: [1000, 500], unitsPerBag: 10, packaging: 'EACH' });
    await agreePrices(orderId, admin, { items: { 0: '0.1000', 1: '0.2000' }, packaging: { 0: '0.5000' } });
    const order = await readPricedOrder(orderId);
    const command = adminOrderEditSchema.parse({
      orderId, requestId: randomUUID(), expectedRevision: order.revision, expectedWorkOrderVersion: order.workOrderVersion,
      fields: { expectedEditVersion: String(order.editVersion) }, items: [{ operation: 'UPDATE', itemId: order.items[1]!.id, quantity: 600 }], pendingChargeResolutions: [],
    });
    const preview = (await editAdminOrder(command, admin, 'preview'))!;
    expect(preview.amountChanges).toEqual(expect.arrayContaining([expect.objectContaining({ key: order.items[1]!.id, before: '100.00', confirmed: true })]));
    await editAdminOrder({ ...command, expectedQuoteToken: preview.quoteToken, expectedPriceRevision: preview.priceRevision, expectedProductionFactsToken: preview.productionFactsToken }, admin, 'save');
    const saved = await readPricedOrder(orderId);
    expect(saved.items[0]!.subtotal.toFixed(2)).toBe('100.00');
    expect(saved.totalAmount.toFixed(2)).toBe(preview.newTotal);
    expect(amountDifferences(saved)).toEqual(NO_DIFFERENCE);
  });
});

import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { Role } from '@/generated/prisma/enums';
import { db } from '@/lib/db';
import { editAdminOrder } from '../admin-edit';
import { adminOrderEditSchema } from '../admin-edit-schema';
import { isTrustedAdminItemPricingSnapshot } from '../admin-pricing-snapshot';
import { previewOrderChangeRequestPricing, reviewOrderChangeRequest } from '../change-request';
import {
  AGREED_REASON, agreePrices, amountDifferences, createSubmittedOrder, NO_DIFFERENCE, previewAndApprove, readPricedOrder, requestChange, resolvePendingCharges,
} from './fixtures/change-request-pricing';
import { createFixtureUser, disposableDatabase, type FixtureActor } from './fixtures/external-order';

vi.mock('server-only', () => ({}));
vi.mock('@/lib/notification/dispatch', () => ({ dispatchNotification: vi.fn(), enqueueNotificationInTransaction: vi.fn() }));

const postgres = disposableDatabase ? describe : describe.skip;
const prefix = `custom_size_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
const NEW_REASON = '按新数量与客户重新议价';

postgres.sequential('含改尺寸款的工单核价后改单 · 真实数据库', { timeout: 60_000 }, () => {
  let admin: FixtureActor;
  let sales: FixtureActor;

  beforeAll(async () => {
    admin = await createFixtureUser(`${prefix}_admin`, Role.ADMIN, '改尺寸管理员');
    sales = await createFixtureUser(`${prefix}_sales`, Role.SALES, '改尺寸销售');
  });

  /** 第 1 款为普通款，第 2 款改尺寸并核定为每个 0.5 元。 */
  async function pricedOrder() {
    const orderId = await createSubmittedOrder(sales, { quantities: [1000, 1000], unitsPerBag: 10, packaging: 'EACH', customSizeItems: [1] });
    await agreePrices(orderId, admin, { items: { 1: '0.5000' }, packaging: { 1: '0.2000' } });
    return orderId;
  }
  const price = (order: Awaited<ReturnType<typeof readPricedOrder>>, overrides: Record<string, unknown> = {}) =>
    ({ itemId: order.items[1]!.id, expectedQuantity: 1200, unitPrice: '0.4500', fixedFee: '30.00', reason: NEW_REASON, ...overrides });

  /** 两款的运费都在核价时议定，数量变化后由审核人重新填写为 20 元。 */
  const freight = (preview: Parameters<typeof resolvePendingCharges>[0]) => resolvePendingCharges(preview, { 'SHIPMENT:1:SHIPPING_FEE': '20.00', 'SHIPMENT:1:PACKING_MATERIAL': '0.00' });
  /** 填齐运费和单价后批准。 */
  async function approve(requestId: string, prices: ReturnType<typeof price>[] = []) {
    const waiting = await previewOrderChangeRequestPricing(requestId, admin);
    return previewAndApprove(requestId, admin, freight(waiting), prices);
  }

  it('只改其他款时，改尺寸款沿用核定单价，不需要重新填写', async () => {
    const orderId = await pricedOrder();
    const before = await readPricedOrder(orderId);
    const { preview } = await approve((await requestChange(orderId, sales, [{ index: 0, quantity: 1200 }])).id);
    const after = await readPricedOrder(orderId);
    expect(preview).toMatchObject({ complete: true, pendingItemPrices: [], newTotal: after.totalAmount.toFixed(2) });
    expect(after.items[1]).toMatchObject({ priceOverrideReason: AGREED_REASON, pricingSnapshot: before.items[1]!.pricingSnapshot });
    expect(after.items[1]!.subtotal.toFixed(2)).toBe('500.00');
    expect(after.items[0]!.subtotal.toFixed(2)).not.toBe(before.items[0]!.subtotal.toFixed(2));
    expect(amountDifferences(after)).toEqual(NO_DIFFERENCE);
  });

  it('改尺寸款同时带配置外说明时，核价后同样可以改单，自己改数量时由审核人填写单价', async () => {
    const orderId = await createSubmittedOrder(sales, { quantities: [1000, 1000], unitsPerBag: 10, packaging: 'EACH', customSizeItems: [1] });
    await db.orderItem.updateMany({ where: { orderId, sequence: 2 }, data: { manualQuoteReason: '依据客户说明调整尺寸' } });
    await agreePrices(orderId, admin, { items: { 1: '0.5000' }, packaging: { 1: '0.2000' } });
    await approve((await requestChange(orderId, sales, [{ index: 0, quantity: 1200 }])).id);
    const kept = await readPricedOrder(orderId);
    expect(kept.items[1]!.subtotal.toFixed(2)).toBe('500.00');

    const request = await requestChange(orderId, sales, [{ index: 1, quantity: 1200 }]);
    expect((await previewOrderChangeRequestPricing(request.id, admin)).pendingItemPrices).toHaveLength(1);
    const { preview } = await approve(request.id, [price(kept)]);
    const after = await readPricedOrder(orderId);
    expect(after.items[1]!.subtotal.toFixed(2)).toBe('570.00');
    expect(after.totalAmount.toFixed(2)).toBe(preview.newTotal);
    expect(amountDifferences(after)).toEqual(NO_DIFFERENCE);
  });

  it('改尺寸款改数量时须由审核人填写单价，填写后预览、批准和写入一致，再次改单仍沿用', async () => {
    const orderId = await pricedOrder();
    const before = await readPricedOrder(orderId);
    const request = await requestChange(orderId, sales, [{ index: 1, quantity: 1200 }]);
    const waiting = await previewOrderChangeRequestPricing(request.id, admin);
    expect(waiting).toMatchObject({ complete: false, newTotal: null, delta: null, pendingItemPrices: [{
      itemId: before.items[1]!.id, previousQuantity: 1000, quantity: 1200, previousUnitPrice: '0.5000', previousFixedFee: '0.00', previousSubtotal: '500.00',
      previousReason: AGREED_REASON, unitPrice: null, fixedFee: null, reason: null,
    }] });
    expect(waiting.items[0]).toMatchObject({ newSubtotal: null, suggestedUnitPrice: null });
    expect(waiting.amountChanges).toContainEqual(expect.objectContaining({ kind: 'ITEM', before: '500.00', after: null, confirmed: true }));
    await expect(approve(request.id)).rejects.toThrow(/单价/);

    const { preview } = await approve(request.id, [price(before)]);
    const after = await readPricedOrder(orderId);
    const item = after.items[1]!;
    expect([item.unitPrice.toFixed(4), item.fixedFee.toFixed(2), item.subtotal.toFixed(2), item.priceOverrideReason]).toEqual(['0.4500', '30.00', '570.00', NEW_REASON]);
    expect(item.suggestedSubtotal).toBeNull();
    expect(isTrustedAdminItemPricingSnapshot(item.pricingSnapshot, item)).toBe(true);
    expect(after.totalAmount.toFixed(2)).toBe(preview.newTotal);
    expect(after).toMatchObject({ pricingStatus: 'ADMIN_CONFIRMED' });
    expect(after.confirmedFee?.toFixed(2)).toBe(preview.newTotal);
    expect(amountDifferences(after)).toEqual(NO_DIFFERENCE);
    const log = await db.orderLog.findFirstOrThrow({ where: { orderId, action: 'CHANGE_REQUEST_APPROVED' } });
    expect(log.changedFields).toMatchObject({ administratorResolvedItems: [{ itemId: item.id, unitPrice: '0.4500', fixedFee: '30.00', reason: NEW_REASON }] });

    await approve((await requestChange(orderId, sales, [{ index: 0, quantity: 1300 }])).id);
    expect((await readPricedOrder(orderId)).items[1]!.subtotal.toFixed(2)).toBe('570.00');
  });

  it('预览后更换单价或依据时不能用原预览批准', async () => {
    const orderId = await pricedOrder();
    const order = await readPricedOrder(orderId);
    const request = await requestChange(orderId, sales, [{ index: 1, quantity: 1200 }]);
    const pendingChargeResolutions = freight(await previewOrderChangeRequestPricing(request.id, admin));
    const preview = await previewOrderChangeRequestPricing(request.id, admin, { pendingChargeResolutions, itemPriceResolutions: [price(order)] });
    expect(preview.complete).toBe(true);
    for (const changed of [{ unitPrice: '0.4600' }, { fixedFee: '0.00' }, { reason: '其他依据' }]) {
      await expect(reviewOrderChangeRequest({ requestId: request.id, decision: 'APPROVE', reviewRemark: null, expectedPriceRevision: preview.priceRevision,
        expectedQuoteToken: preview.quoteToken!, expectedProductionFactsToken: preview.productionFactsToken, pendingChargeResolutions, itemPriceResolutions: [price(order, changed)] }, admin)).rejects.toThrow('请刷新计价预览');
    }
    expect((await readPricedOrder(orderId)).items[1]!.quantity).toBe(1000);
  });

  it('不接受不需要填写单价的款式，也不接受按其他数量填写的单价', async () => {
    const orderId = await pricedOrder();
    const order = await readPricedOrder(orderId);
    const request = await requestChange(orderId, sales, [{ index: 1, quantity: 1200 }]);
    const preview = (resolution: ReturnType<typeof price>) => previewOrderChangeRequestPricing(request.id, admin, { itemPriceResolutions: [resolution] });
    await expect(preview(price(order, { expectedQuantity: 1100 }))).rejects.toThrow('数量已变化');
    await expect(preview(price(order, { itemId: order.items[0]!.id }))).rejects.toThrow('不需要');
  });

  it('改尺寸款尚未核价时仍须先完成核价，不能改单', async () => {
    const orderId = await createSubmittedOrder(sales, { quantities: [1000, 1000], unitsPerBag: 10, packaging: 'EACH', customSizeItems: [1] });
    await expect(requestChange(orderId, sales, [{ index: 1, quantity: 1200 }])).rejects.toThrow('改尺寸需人工核价');
  });

  it('管理员直接编辑时同样填写单价后才能保存', async () => {
    const orderId = await pricedOrder();
    const order = await readPricedOrder(orderId);
    const command = adminOrderEditSchema.parse({
      orderId, requestId: randomUUID(), expectedRevision: order.revision, expectedWorkOrderVersion: order.workOrderVersion,
      fields: { expectedEditVersion: String(order.editVersion) }, items: [{ operation: 'UPDATE', itemId: order.items[1]!.id, quantity: 1200 }],
    });
    const waiting = (await editAdminOrder(command, admin, 'preview'))!;
    expect(waiting).toMatchObject({ complete: false, newTotal: null, pendingItemPrices: [{ itemId: order.items[1]!.id, unitPrice: null }] });
    expect(waiting.blockers).toContain('请填写改尺寸款的单价和依据并重新预览');

    const priced = { ...command, pendingChargeResolutions: freight({ pendingCharges: waiting.pendingCharges! }), itemPriceResolutions: [price(order)] };
    const preview = (await editAdminOrder(priced, admin, 'preview'))!;
    expect(preview).toMatchObject({ complete: true, blockers: [] });
    await editAdminOrder({ ...priced, expectedQuoteToken: preview.quoteToken, expectedPriceRevision: preview.priceRevision, expectedProductionFactsToken: preview.productionFactsToken }, admin, 'save');
    const saved = await readPricedOrder(orderId);
    expect(saved.items[1]!.subtotal.toFixed(2)).toBe('570.00');
    expect(saved.totalAmount.toFixed(2)).toBe(preview.newTotal);
  });
});

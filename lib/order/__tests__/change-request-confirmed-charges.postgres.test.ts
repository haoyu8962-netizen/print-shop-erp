import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { Role } from '@/generated/prisma/enums';
import { editAdminOrder } from '../admin-edit';
import { adminOrderEditSchema } from '../admin-edit-schema';
import { previewOrderChangeRequestPricing } from '../change-request';
import { saveOrderManualCharge } from '../commercial-details';
import { finalizeFulfillmentPricing, previewFulfillmentPricing } from '../fulfillment-pricing';
import {
  AGREED_REASON, agreePrices, amountDifferences, chargeOf, createSubmittedOrder, NO_DIFFERENCE, previewAndApprove, readPricedOrder,
  registerWeights, requestChange, resolvePendingCharges,
} from './fixtures/change-request-pricing';
import { createFixtureUser, disposableDatabase, type FixtureActor } from './fixtures/external-order';

vi.mock('server-only', () => ({}));
vi.mock('@/lib/notification/dispatch', () => ({ dispatchNotification: vi.fn(), enqueueNotificationInTransaction: vi.fn() }));

const postgres = disposableDatabase ? describe : describe.skip;
const prefix = `change_fee_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
const [SHIPPING_1, SHIPPING_2, CARTON_1] = ['SHIPMENT:1:SHIPPING_FEE', 'SHIPMENT:2:SHIPPING_FEE', 'SHIPMENT:1:PACKING_MATERIAL'];

postgres.sequential('修改数量后的核定物流收费 · 真实数据库', { timeout: 60_000 }, () => {
  let admin: FixtureActor;
  let sales: FixtureActor;

  beforeAll(async () => {
    admin = await createFixtureUser(`${prefix}_admin`, Role.ADMIN, '改单收费管理员');
    sales = await createFixtureUser(`${prefix}_sales`, Role.SALES, '改单收费销售');
  });

  const twoAddresses = (quantity = 1000) => createSubmittedOrder(sales, { quantities: [quantity], secondShipment: [300], unitsPerBag: 10, packaging: 'SINGLE_STYLE' });

  it('分货没有变化的地址保留核定运费，分货变化的地址须由审核人重新填写', async () => {
    const orderId = await twoAddresses();
    await agreePrices(orderId, admin, { shipping: { 0: '30.00', 1: '25.00' } });
    const request = await requestChange(orderId, sales, [{ index: 0, quantity: 1050 }]);

    const first = await previewOrderChangeRequestPricing(request.id, admin);
    expect(first).toMatchObject({ complete: false, newTotal: null, pendingCharges: [{
      businessKey: SHIPPING_1, categoryCode: 'SHIPPING_FEE', amount: null, previousAmount: '30.00', previousReason: AGREED_REASON, suggestedAmount: expect.stringMatching(/^\d+\.\d{2}$/),
    }] });
    await expect(previewAndApprove(request.id, admin)).rejects.toThrow('请补齐本次修改后的全部待核物流费');

    const { preview } = await previewAndApprove(request.id, admin, resolvePendingCharges(first, { [SHIPPING_1]: '36.00' }));
    const order = await readPricedOrder(orderId);
    expect([chargeOf(order, 1, 'SHIPPING_FEE'), chargeOf(order, 2, 'SHIPPING_FEE')].map((row) => [row.amount?.toFixed(2), row.overrideReason]))
      .toEqual([['36.00', '承运商报价'], ['25.00', AGREED_REASON]]);
    expect(order.totalAmount.toFixed(2)).toBe(preview.newTotal);
    expect(order).toMatchObject({ pricingStatus: 'ADMIN_CONFIRMED' });
    expect(order.confirmedFee?.toFixed(2)).toBe(preview.newTotal);
    expect(amountDifferences(order)).toEqual(NO_DIFFERENCE);
  });

  it('核定纸箱费与新建议不同时同样须重新填写，不与快递费共用依据', async () => {
    const orderId = await twoAddresses();
    await agreePrices(orderId, admin, { shipping: { 0: '30.00' }, carton: { 0: '8.00' } });
    const request = await requestChange(orderId, sales, [{ index: 0, quantity: 1050 }]);
    const first = await previewOrderChangeRequestPricing(request.id, admin);
    expect(first.pendingCharges.map((row) => [row.businessKey, row.categoryCode, row.previousAmount])).toEqual([
      [SHIPPING_1, 'SHIPPING_FEE', '30.00'], [CARTON_1, 'PACKING_MATERIAL', '8.00'],
    ]);

    const resolutions = resolvePendingCharges(first, { [SHIPPING_1]: '30.00', [CARTON_1]: '9.50' })
      .map((row) => row.businessKey === CARTON_1 ? { ...row, reason: '加固纸箱' } : row);
    const { preview } = await previewAndApprove(request.id, admin, resolutions);
    const order = await readPricedOrder(orderId);
    expect([chargeOf(order, 1, 'SHIPPING_FEE'), chargeOf(order, 1, 'PACKING_MATERIAL')].map((row) => [row.amount?.toFixed(2), row.overrideReason]))
      .toEqual([['30.00', '承运商报价'], ['9.50', '加固纸箱']]);
    expect(order.totalAmount.toFixed(2)).toBe(preview.newTotal);
    expect(amountDifferences(order)).toEqual(NO_DIFFERENCE);
  });

  /** 1,000 个，运费核定 300 元，已减免 280 元。 */
  async function reducedOrder() {
    const orderId = await createSubmittedOrder(sales, { quantities: [1000], unitsPerBag: 10, packaging: 'SINGLE_STYLE' });
    await agreePrices(orderId, admin, { shipping: { 0: '300.00' } });
    const { priceRevision } = await readPricedOrder(orderId);
    await saveOrderManualCharge({ orderId, chargeId: null, expectedPriceRevision: priceRevision, categoryCode: 'APPROVED_ADJUSTMENT', description: '售后折让',
      amount: '-280.00', reason: '客户协商', approvalReference: '审批单 1' }, admin);
    return orderId;
  }

  it('减免大于未核定运费时的临时合计，仍先列出待填写运费，填写后再核对合计', async () => {
    const orderId = await reducedOrder();
    const request = await requestChange(orderId, sales, [{ index: 0, quantity: 500 }]);
    const first = await previewOrderChangeRequestPricing(request.id, admin);
    expect(first).toMatchObject({ complete: false, newTotal: null, delta: null, pendingCharges: [{ businessKey: SHIPPING_1, previousAmount: '300.00' }] });
    await expect(previewOrderChangeRequestPricing(request.id, admin, { pendingChargeResolutions: resolvePendingCharges(first, { [SHIPPING_1]: '10.00' }) }))
      .rejects.toThrow('减免会使工单合计低于加工费');

    const { preview } = await previewAndApprove(request.id, admin, resolvePendingCharges(first, { [SHIPPING_1]: '300.00' }));
    const order = await readPricedOrder(orderId);
    expect(order.totalAmount.toFixed(2)).toBe(preview.newTotal);
    expect(amountDifferences(order)).toEqual(NO_DIFFERENCE);
  });

  it('管理员直接编辑有减免的工单时，同样先取得待填写运费再保存', async () => {
    const orderId = await reducedOrder();
    const order = await readPricedOrder(orderId);
    const command = adminOrderEditSchema.parse({
      orderId, requestId: randomUUID(), expectedRevision: order.revision, expectedWorkOrderVersion: order.workOrderVersion,
      fields: { expectedEditVersion: String(order.editVersion) }, items: [{ operation: 'UPDATE', itemId: order.items[0]!.id, quantity: 500 }], pendingChargeResolutions: [],
    });
    const first = (await editAdminOrder(command, admin, 'preview'))!;
    expect(first).toMatchObject({ complete: false, newTotal: null, pendingCharges: [{ businessKey: SHIPPING_1 }] });
    const filled = { ...command, pendingChargeResolutions: resolvePendingCharges({ pendingCharges: first.pendingCharges! }, { [SHIPPING_1]: '300.00' }) };
    const preview = (await editAdminOrder(filled, admin, 'preview'))!;
    await editAdminOrder({ ...filled, expectedQuoteToken: preview.quoteToken, expectedPriceRevision: preview.priceRevision, expectedProductionFactsToken: preview.productionFactsToken }, admin, 'save');
    expect((await readPricedOrder(orderId)).totalAmount.toFixed(2)).toBe(preview.newTotal);
  });

  it('整单超过自动运费上限时，分货没有变化的地址仍保留核定运费', async () => {
    const orderId = await twoAddresses();
    await agreePrices(orderId, admin, { shipping: { 0: '30.00', 1: '25.00' } });
    const request = await requestChange(orderId, sales, [{ index: 0, quantity: 2300 }]);
    const first = await previewOrderChangeRequestPricing(request.id, admin);
    expect(first.pendingCharges).toMatchObject([{ businessKey: SHIPPING_1, previousAmount: '30.00', suggestedAmount: null }]);
    const { preview } = await previewAndApprove(request.id, admin, resolvePendingCharges(first, { [SHIPPING_1]: '60.00' }));
    const order = await readPricedOrder(orderId);
    expect(chargeOf(order, 2, 'SHIPPING_FEE')).toMatchObject({ overrideReason: AGREED_REASON });
    expect(chargeOf(order, 2, 'SHIPPING_FEE').amount?.toFixed(2)).toBe('25.00');
    expect(order.totalAmount.toFixed(2)).toBe(preview.newTotal);
    expect(order.pricingStatus).toBe('ADMIN_CONFIRMED');
  });

  it('核定时金额等于当时建议的运费随数量重新计算，不要求重新填写', async () => {
    const orderId = await createSubmittedOrder(sales, { quantities: [500], unitsPerBag: 10, packaging: 'SINGLE_STYLE' });
    await registerWeights(orderId, admin, ['3']);
    const request = await requestChange(orderId, sales, [{ index: 0, quantity: 2000 }]);
    const { preview } = await previewAndApprove(request.id, admin);
    expect(preview.pendingCharges).toEqual([]);
    const order = await readPricedOrder(orderId);
    const shipping = chargeOf(order, 1, 'SHIPPING_FEE');
    expect(shipping.amount?.toFixed(2)).toBe(shipping.suggestedAmount?.toFixed(2));
    expect(shipping.overrideReason).toBeNull();
  });

  it('新建议恰好等于核定金额时保留核定依据，再次改数量仍须重新填写', async () => {
    const orderId = await createSubmittedOrder(sales, { quantities: [1000], unitsPerBag: 10, packaging: 'SINGLE_STYLE' });
    await agreePrices(orderId, admin, { shipping: { 0: '19.30' }, carton: { 0: '5.00' } });
    const change = async (quantity: number) => (await requestChange(orderId, sales, [{ index: 0, quantity }])).id;

    const { preview } = await previewAndApprove(await change(2000), admin);
    expect(preview.pendingCharges).toEqual([]);
    const saved = await readPricedOrder(orderId);
    for (const [category, amount] of [['SHIPPING_FEE', '19.30'], ['PACKING_MATERIAL', '5.00']] as const) {
      const charge = chargeOf(saved, 1, category);
      expect([charge.amount?.toFixed(2), charge.suggestedAmount?.toFixed(2), charge.overrideReason]).toEqual([amount, amount, AGREED_REASON]);
    }
    expect(saved.totalAmount.toFixed(2)).toBe(preview.newTotal);
    expect(amountDifferences(saved)).toEqual(NO_DIFFERENCE);

    const requestId = await change(500);
    const first = await previewOrderChangeRequestPricing(requestId, admin);
    expect(first.pendingCharges.map((row) => [row.businessKey, row.previousAmount, row.previousReason, row.suggestedAmount])).toEqual([
      [SHIPPING_1, '19.30', AGREED_REASON, '5.80'], [CARTON_1, '5.00', AGREED_REASON, '1.00'],
    ]);
    await previewAndApprove(requestId, admin, resolvePendingCharges(first, { [SHIPPING_1]: '5.80', [CARTON_1]: '5.00' }));
    const again = await previewOrderChangeRequestPricing(await change(1000), admin);
    expect(again.pendingCharges.map((row) => [row.businessKey, row.previousAmount])).toEqual([[SHIPPING_1, '5.80'], [CARTON_1, '5.00']]);
  });

  it.each(['CHANGED', 'ALL'] as const)('只更正其他地址的重量时，恰好等于建议的议定运费仍按议定金额处理（提交范围 %s）', async (scope) => {
    const orderId = await createSubmittedOrder(sales, { quantities: [1000], secondShipment: [500], unitsPerBag: 10, packaging: 'SINGLE_STYLE' });
    await agreePrices(orderId, admin, { shipping: { 0: '10.30' } });
    await previewAndApprove((await requestChange(orderId, sales, [{ index: 0, quantity: 1500 }])).id, admin);
    await registerWeights(orderId, admin, [null, '4'], scope);
    const first = await previewOrderChangeRequestPricing((await requestChange(orderId, sales, [{ index: 0, quantity: 1000 }])).id, admin);
    expect(first.pendingCharges.map((row) => [row.businessKey, row.previousAmount])).toEqual([[SHIPPING_1, '10.30']]);
  });

  it.each(['CHANGED', 'ALL'] as const)('只更正其他地址时，与建议不同的核定运费保留金额和依据，以后改数量仍须核定（提交范围 %s）', async (scope) => {
    const orderId = await createSubmittedOrder(sales, { quantities: [1500], secondShipment: [500], unitsPerBag: 10, packaging: 'SINGLE_STYLE' });
    await registerWeights(orderId, admin, ['12', null]);
    await agreePrices(orderId, admin, { shipping: { 0: '22.00' } });
    const before = chargeOf(await readPricedOrder(orderId), 1, 'SHIPPING_FEE');
    await registerWeights(orderId, admin, [null, '4'], scope);
    const after = chargeOf(await readPricedOrder(orderId), 1, 'SHIPPING_FEE');
    expect([after.amount?.toFixed(2), after.suggestedAmount?.toFixed(2), after.overrideReason]).toEqual(['22.00', before.suggestedAmount?.toFixed(2), AGREED_REASON]);

    const next = await previewOrderChangeRequestPricing((await requestChange(orderId, sales, [{ index: 0, quantity: 1000 }])).id, admin);
    expect(next.pendingCharges.map((row) => [row.businessKey, row.previousAmount, row.previousReason])).toEqual([[SHIPPING_1, '22.00', AGREED_REASON]]);
  });

  it('没有更正的地址只填了调整说明时，仍沿用核定金额和原依据', async () => {
    const orderId = await createSubmittedOrder(sales, { quantities: [1000], secondShipment: [500], unitsPerBag: 10, packaging: 'SINGLE_STYLE' });
    await agreePrices(orderId, admin, { shipping: { 0: '49.01' } });
    const order = await readPricedOrder(orderId);
    const command = { orderId, isSfCollect: false, shipments: order.shipments.map((shipment, index) => ({
      shipmentId: shipment.id, destinationProvince: shipment.destinationProvince, weightKg: null,
      shippingFee: index === 1 ? '23.47' : null, customerChargeOverrideReason: index === 1 ? '第二票新价' : '没有填写金额的说明',
    })) };
    const preview = await previewFulfillmentPricing(command, admin);
    await finalizeFulfillmentPricing({ ...command, expectedOrderRevision: preview.expectedOrderRevision, expectedEditVersion: preview.expectedEditVersion,
      expectedWorkOrderVersion: preview.expectedWorkOrderVersion, expectedPriceRevision: preview.expectedPriceRevision, previewToken: preview.previewToken, idempotencyKey: randomUUID() }, admin);
    const saved = await readPricedOrder(orderId);
    expect([1, 2].map((sequence) => { const charge = chargeOf(saved, sequence, 'SHIPPING_FEE'); return [charge.amount?.toFixed(2), charge.overrideReason]; }))
      .toEqual([['49.01', AGREED_REASON], ['23.47', '第二票新价']]);
  });

  it('更正重量后重新计算的运费不再按议定金额处理', async () => {
    const orderId = await createSubmittedOrder(sales, { quantities: [1000], unitsPerBag: 10, packaging: 'SINGLE_STYLE' });
    await agreePrices(orderId, admin, { shipping: { 0: '19.30' } });
    await previewAndApprove((await requestChange(orderId, sales, [{ index: 0, quantity: 2000 }])).id, admin);
    await registerWeights(orderId, admin, ['12']);
    const { preview } = await previewAndApprove((await requestChange(orderId, sales, [{ index: 0, quantity: 500 }])).id, admin);
    expect(preview.pendingCharges).toEqual([]);
  });

  it('管理员重新核定为当时建议后，不再按协议金额处理', async () => {
    const orderId = await createSubmittedOrder(sales, { quantities: [1000], unitsPerBag: 10, packaging: 'SINGLE_STYLE' });
    await agreePrices(orderId, admin, { shipping: { 0: '19.30' } });
    await previewAndApprove((await requestChange(orderId, sales, [{ index: 0, quantity: 2000 }])).id, admin);
    for (const amount of ['25.00', '19.30']) await agreePrices(orderId, admin, { shipping: { 0: amount } });
    const { preview } = await previewAndApprove((await requestChange(orderId, sales, [{ index: 0, quantity: 500 }])).id, admin);
    expect(preview.pendingCharges).toEqual([]);
    expect(chargeOf(await readPricedOrder(orderId), 1, 'SHIPPING_FEE').amount?.toFixed(2)).toBe('5.80');
  });

  it('只改每袋数量时保留全部核定物流收费', async () => {
    const orderId = await twoAddresses();
    await agreePrices(orderId, admin, { shipping: { 0: '30.00', 1: '25.00' }, carton: { 0: '8.00' } });
    const { preview } = await previewAndApprove((await requestChange(orderId, sales, [{ index: 0, pack: 5 }])).id, admin);
    const order = await readPricedOrder(orderId);
    expect(preview.pendingCharges).toEqual([]);
    expect([[1, 'SHIPPING_FEE'], [2, 'SHIPPING_FEE'], [1, 'PACKING_MATERIAL']].map(([sequence, category]) => chargeOf(order, sequence as number, category as 'SHIPPING_FEE').amount?.toFixed(2)))
      .toEqual(['30.00', '25.00', '8.00']);
    expect(order.totalAmount.toFixed(2)).toBe(preview.newTotal);
  });

  it('管理员直接编辑工单时列出须重新填写的运费，补齐后可以保存', async () => {
    const orderId = await twoAddresses();
    await agreePrices(orderId, admin, { shipping: { 0: '30.00', 1: '25.00' } });
    const order = await readPricedOrder(orderId);
    const edit = (pendingChargeResolutions: unknown[], expected: object = {}) => adminOrderEditSchema.parse({
      orderId, requestId: randomUUID(), expectedRevision: order.revision, expectedWorkOrderVersion: order.workOrderVersion,
      fields: { expectedEditVersion: String(order.editVersion) }, items: [{ operation: 'UPDATE', itemId: order.items[0]!.id, quantity: 1050 }], pendingChargeResolutions, ...expected,
    });
    const first = (await editAdminOrder(edit([]), admin, 'preview'))!;
    expect(first).toMatchObject({ complete: false, blockers: ['请补齐本次待核收费并重新预览'], pendingCharges: [{ businessKey: SHIPPING_1 }] });

    const input = edit(resolvePendingCharges({ pendingCharges: first.pendingCharges! }, { [SHIPPING_1]: '36.00' }));
    const reviewed = (await editAdminOrder(input, admin, 'preview'))!;
    expect(reviewed).toMatchObject({ complete: true, blockers: [] });
    await editAdminOrder({ ...input, expectedQuoteToken: reviewed.quoteToken, expectedPriceRevision: reviewed.priceRevision, expectedProductionFactsToken: reviewed.productionFactsToken }, admin, 'save');
    const saved = await readPricedOrder(orderId);
    expect(saved.totalAmount.toFixed(2)).toBe(reviewed.newTotal);
    expect([SHIPPING_1, SHIPPING_2].map((key) => saved.customerCharges.find((row) => row.businessKey === key)?.amount?.toFixed(2))).toEqual(['36.00', '25.00']);
  });
});

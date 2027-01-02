import { randomUUID } from 'node:crypto';
import Decimal from 'decimal.js';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { Role } from '@/generated/prisma/enums';
import { db } from '@/lib/db';
import { setOrderSfCollect } from '@/lib/order';
import { addOrderShipment } from '../add-shipment';
import type { AddOrderShipmentInput } from '../add-shipment-schema';
import { adminFeeRows, feeEditorCommand } from '../admin-fee-draft';
import { rejectFactoryOrder } from '../admin-workflow';
import { finalizeFulfillmentPricing, previewFulfillmentPricing } from '../fulfillment-pricing';
import { finalizeOrderPricing, previewOrderPricingReview } from '../pricing-review';
import { createExternalDraft, createFixtureUser, createSampleShipmentDraft, disposableDatabase, submitWithLatestQuote, type FixtureActor } from './fixtures/external-order';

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

async function submittedOrder(quantity: number, options: Partial<Parameters<typeof createExternalDraft>[1]> = {}) {
  const orderId = await createExternalDraft(sales, { quantity, unitsPerBag: 10, ...options });
  await submitWithLatestQuote(orderId, sales);
  return orderId;
}

/** 某一票快递费保存后的状态、金额与说明。 */
async function shippingCharge(orderId: string, sequence: number) {
  const charge = await db.orderCustomerCharge.findFirstOrThrow({ where: { orderId, businessKey: `SHIPMENT:${sequence}:SHIPPING_FEE` } });
  return { status: charge.status, amount: charge.amount?.toFixed(2) ?? null, suggestedAmount: charge.suggestedAmount?.toFixed(2) ?? null, overrideReason: charge.overrideReason };
}

/** 核价表单各票快递费的预填值；空字符串表示须由管理员填写。 */
async function prefilledShipping(orderId: string) {
  const review = await previewOrderPricingReview(orderId, admin, new Date(), true);
  return { review, values: adminFeeRows(review).filter((row) => row.key.endsWith(':shipping')).map((row) => row.fields[0]!.value) };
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

postgres.sequential('顺丰到付工单分货 · 真实数据库', { timeout: 60_000 }, () => {
  const waivedBy = async (orderId: string) => (await db.orderCustomerCharge.findMany({
    where: { orderId, category: { code: 'SHIPPING_FEE' } }, orderBy: { businessKey: 'asc' },
  })).map((charge) => ({ status: charge.status, amount: charge.amount?.toFixed(2), createdById: charge.createdById, finalizedById: charge.finalizedById, hasTime: charge.finalizedAt !== null }));
  const waived = (createdById: string, finalizedById: string) => ({ status: 'WAIVED', amount: '0.00', createdById, finalizedById, hasTime: true });

  it('1,000 件分出 500 件再分出 200 件，新地址快递费免收并记录操作人，纸箱费按整单收一次', async () => {
    const orderId = await submittedOrder(1000, { isSfCollect: true });
    const before = await facts(orderId);
    const preview = await split(orderId, 1, 500);
    expect(preview).toMatchObject({ delta: '0.00', newTotal: before.total });
    await split(orderId, 2, 200);
    const result = await facts(orderId);
    expect(result.shipments).toEqual([
      { quantity: 500, shipping: '0.00', carton: '3.00' },
      { quantity: 300, shipping: '0.00', carton: '0.00' },
      { quantity: 200, shipping: '0.00', carton: '0.00' },
    ]);
    expect(result).toMatchObject({ total: before.total, details: before.total, processing: before.processing });
    expect(await waivedBy(orderId)).toEqual([waived(sales.id, sales.id), waived(admin.id, admin.id), waived(admin.id, admin.id)]);
    const shipments = await db.orderShipment.findMany({ where: { orderId } });
    expect(shipments.map((shipment) => shipment.carrierCode)).toEqual(['SF', 'SF', 'SF']);
  });

  it('填写加固纸箱费时，到付快递费仍免收；核价后取消到付，两个地址都按寄付计费', async () => {
    const orderId = await submittedOrder(1000, { isSfCollect: true });
    const preview = await split(orderId, 1, 500, { packingMaterialFee: '4.00', overrideReason: '加固纸箱' });
    expect(preview.charges.map((row) => row.shippingFee)).toEqual(['0.00', '0.00']);
    expect((await facts(orderId)).shipments[1]).toEqual({ quantity: 500, shipping: '0.00', carton: '4.00' });
    const review = await previewOrderPricingReview(orderId, admin, new Date(), true);
    await finalizeOrderPricing(feeEditorCommand(review, {}, '核对分货费用'), admin);
    expect((await facts(orderId)).shipments.map((row) => row.shipping)).toEqual(['0.00', '0.00']);
    await (await confirmFulfillment(orderId, [])).confirm();
    const result = await facts(orderId);
    expect(result.shipments.map((row) => row.shipping)).toEqual(['5.80', '5.80']);
    expect(result.total).toBe(result.details);
  });

  const sampleDrafts = {
    建单时选择到付: () => createSampleShipmentDraft(sales, true),
    草稿改为到付: async () => {
      const orderId = await createSampleShipmentDraft(sales);
      await setOrderSfCollect(orderId, true, sales);
      return orderId;
    },
  };
  for (const entry of ['建单时选择到付', '草稿改为到付'] as const) for (const role of ['销售本人', '管理员'] as const) {
    it(`寄样单${entry}，提交后由${role}分出 1 件，两个地址的快递费都免收并记录操作人`, async () => {
      const actor = role === '管理员' ? admin : sales;
      const orderId = await sampleDrafts[entry]();
      await submitWithLatestQuote(orderId, sales);
      const before = await facts(orderId);
      const preview = await split(orderId, 1, 1, {}, actor);
      expect(preview).toMatchObject({ delta: '0.00', newTotal: before.total });
      const result = await facts(orderId);
      expect(result.shipments).toEqual([
        { quantity: 1, shipping: '0.00', carton: before.total },
        { quantity: 1, shipping: '0.00', carton: '0.00' },
      ]);
      expect(result).toMatchObject({ total: before.total, details: before.total });
      expect(await waivedBy(orderId)).toEqual([waived(sales.id, sales.id), waived(actor.id, actor.id)]);
    });
  }

  for (const addressCount of [1, 2]) {
    it(`寄往香港的寄样单改为到付后被驳回，${addressCount} 个地址都能重新提交，快递费仍为零元`, async () => {
      const orderId = await createSampleShipmentDraft(sales, false, '香港');
      await submitWithLatestQuote(orderId, sales);
      expect(await shippingCharge(orderId, 1)).toEqual(pendingFreight);
      await setOrderSfCollect(orderId, true, sales);
      if (addressCount === 2) await split(orderId, 1, 1);
      const before = await facts(orderId);
      expect(before.shipments.map((row) => row.shipping)).toEqual(Array(addressCount).fill('0.00'));
      await rejectFactoryOrder({ orderId, reasonCode: 'DESIGN_ERROR', reasonNote: '样品款式需核对', affectedFigs: [1], idempotencyKey: randomUUID() }, admin);
      await submitWithLatestQuote(orderId, sales);
      expect(await facts(orderId)).toEqual(before);
      expect(await waivedBy(orderId)).toEqual([sales.id, admin.id].slice(0, addressCount).map((createdById) => waived(createdById, sales.id)));
    });
  }

  /** 此前提交的到付寄样单，快递费在收费明细和核价记录中都保存为预估零元。 */
  async function storeAsEstimatedZero(orderId: string) {
    await db.orderCustomerCharge.updateMany({ where: { orderId, category: { code: 'SHIPPING_FEE' } }, data: { status: 'ESTIMATED', finalizedById: null, finalizedAt: null } });
    const revisions = await db.orderPricingRevision.findMany({ where: { orderId } });
    await db.$transaction(async (tx) => {
      // 核价记录由触发器禁止修改，只在本事务中停用触发器来还原旧数据。
      await tx.$executeRaw`SET LOCAL session_replication_role = replica`;
      for (const revision of revisions) {
        const snapshot = revision.snapshot as { customerCharges: { categoryCode: string; status: string }[] };
        await tx.orderPricingRevision.update({ where: { id: revision.id }, data: { snapshot: { ...snapshot,
          customerCharges: snapshot.customerCharges.map((charge) => charge.categoryCode === 'SHIPPING_FEE' ? { ...charge, status: 'ESTIMATED' } : charge) } } });
      }
    });
  }
  for (const stored of ['免收', '预估零元'] as const) {
    it(`快递费保存为${stored}的到付寄样单首次改寄付，填写重量后按原价目计算快递费`, async () => {
      const prepaid = await createSampleShipmentDraft(sales);
      await submitWithLatestQuote(prepaid, sales);
      const expected = (await facts(prepaid)).shipments[0]!.shipping;
      const { weightKg } = await db.orderShipment.findFirstOrThrow({ where: { orderId: prepaid } });

      const orderId = await createSampleShipmentDraft(sales, true);
      await submitWithLatestQuote(orderId, sales);
      expect(await waivedBy(orderId)).toEqual([waived(sales.id, sales.id)]);
      if (stored === '预估零元') await storeAsEstimatedZero(orderId);
      const before = await facts(orderId);
      const changed = await confirmFulfillment(orderId, [{ weightKg: weightKg!.toString() }]);
      expect(changed.preview).toMatchObject({ canConfirm: true, issues: [], delta: expected });
      await changed.confirm();
      const result = await facts(orderId);
      expect(result.shipments).toEqual([{ ...before.shipments[0]!, shipping: expected }]);
      expect(result.total).toBe(result.details);
    });

    it(`快递费保存为${stored}的到付寄样单由销售取消到付后，管理员按原价目核定，不沿用零元`, async () => {
      const orderId = await createSampleShipmentDraft(sales, true);
      await submitWithLatestQuote(orderId, sales);
      if (stored === '预估零元') await storeAsEstimatedZero(orderId);
      await setOrderSfCollect(orderId, false, sales, [], await fulfillmentGuard(orderId));
      const changed = await confirmFulfillment(orderId, [{ weightKg: '1' }]);
      expect(changed.preview).toMatchObject({ canConfirm: true, issues: [] });
      await changed.confirm();
      const result = await facts(orderId);
      expect(Number(result.shipments[0]!.shipping)).toBeGreaterThan(0);
      expect(result.total).toBe(result.details);
    });

    for (const role of ['销售', '管理员'] as const) for (const [shippingFee, reason] of [['20.00', '协议价'], ['0.00', '客户自提']] as const) {
      it(`快递费保存为${stored}的到付寄样单改寄付并核定 ${shippingFee} 元后，由${role}切换到付再改回，仍恢复核定金额和依据`, async () => {
        const orderId = await createSampleShipmentDraft(sales, true);
        await submitWithLatestQuote(orderId, sales);
        if (stored === '预估零元') await storeAsEstimatedZero(orderId);
        await (await confirmFulfillment(orderId, [{ weightKg: '1', shippingFee, reason }])).confirm();
        const approved = await facts(orderId);
        expect(await shippingCharge(orderId, 1)).toMatchObject({ status: 'ESTIMATED', amount: shippingFee, overrideReason: reason });

        if (role === '管理员') {
          await (await confirmFulfillment(orderId, [], true)).confirm();
        } else {
          await setOrderSfCollect(orderId, true, sales, [], await fulfillmentGuard(orderId));
        }
        expect(await shippingCharge(orderId, 1)).toMatchObject({ status: 'WAIVED', amount: '0.00' });
        if (role === '销售') await setOrderSfCollect(orderId, false, sales, [], await fulfillmentGuard(orderId));
        const restored = await confirmFulfillment(orderId, []);
        expect(restored.preview).toMatchObject({ canConfirm: true, issues: [], newTotal: approved.total });
        await restored.confirm();
        expect(await shippingCharge(orderId, 1)).toMatchObject({ status: 'ESTIMATED', amount: shippingFee, overrideReason: reason });
        expect(await facts(orderId)).toEqual(approved);
      });
    }
  }
});

const pendingFreight = { status: 'PENDING_AMOUNT', amount: null, suggestedAmount: null, overrideReason: null };

postgres.sequential('未填写且无法自动计算的快递费保持待核 · 真实数据库', { timeout: 60_000 }, () => {
  it('新地址只填纸箱费时快递费待核，再次从该地址分货也不变成零元', async () => {
    const orderId = await submittedOrder(1000);
    const preview = await split(orderId, 1, 500, { destinationProvince: '香港', packingMaterialFee: '3.00', overrideReason: '加固纸箱' });
    expect(preview.charges[1]).toEqual({ sequence: 2, shippingFee: null, packingMaterialFee: '3.00' });
    expect(await shippingCharge(orderId, 2)).toEqual(pendingFreight);
    expect((await facts(orderId)).shipments[1]).toEqual({ quantity: 500, shipping: 'PENDING_AMOUNT', carton: '3.00' });

    await split(orderId, 2, 200);
    expect(await shippingCharge(orderId, 2)).toEqual(pendingFreight);
    expect((await facts(orderId)).shipments.map((row) => row.carton)).toEqual(['3.00', '3.00', '0.00']);

    const { review, values } = await prefilledShipping(orderId);
    expect(values).toEqual(['5.80', '', '4.30']);
    await expect(finalizeOrderPricing(feeEditorCommand(review, {}, '核对费用'), admin)).rejects.toThrow('地址 2 的快递费必须由管理员填写');
    await finalizeOrderPricing(feeEditorCommand(review, { [`${review.shipments[1]!.shipmentId}:shipping`]: '46.00' }, '香港专线报价'), admin);
    const result = await facts(orderId);
    expect(result.shipments[1]!.shipping).toBe('46.00');
    expect(result.total).toBe(result.details);
  });

  it('装盒工单未称重，分货时只填纸箱费，两票快递费都待核', async () => {
    const orderId = await submittedOrder(101, { packagingMode: 'BOX_RED_CARD' });
    const preview = await split(orderId, 1, 3, { packingMaterialFee: '5.00', overrideReason: '单独装箱' });
    expect(preview.charges.map((row) => row.shippingFee)).toEqual([null, null]);
    expect(await shippingCharge(orderId, 1)).toEqual(pendingFreight);
    expect(await shippingCharge(orderId, 2)).toEqual(pendingFreight);
    expect((await prefilledShipping(orderId)).values).toEqual(['', '']);
  });

  it('管理员明确填写零元快递费时按零元保存并保留说明', async () => {
    const orderId = await submittedOrder(1000);
    const preview = await split(orderId, 1, 500, { destinationProvince: '香港', shippingFee: '0', overrideReason: '客户自提' });
    expect(preview.charges[1]!.shippingFee).toBe('0.00');
    expect(await shippingCharge(orderId, 2)).toEqual({ status: 'ESTIMATED', amount: '0.00', suggestedAmount: null, overrideReason: '客户自提' });
  });

  it('2,200 件标记到付再取消，快递费恢复待核，核价须填写金额', async () => {
    const orderId = await submittedOrder(2200);
    const before = await facts(orderId);
    await setOrderSfCollect(orderId, true, sales);
    expect(await shippingCharge(orderId, 1)).toMatchObject({ status: 'WAIVED', amount: '0.00' });
    await setOrderSfCollect(orderId, false, sales);
    expect(await shippingCharge(orderId, 1)).toEqual(pendingFreight);
    expect(await facts(orderId)).toEqual(before);

    const { review, values } = await prefilledShipping(orderId);
    expect(values).toEqual(['']);
    await expect(finalizeOrderPricing(feeEditorCommand(review, {}, '核对费用'), admin)).rejects.toThrow('地址 1 的快递费必须由管理员填写');
    await finalizeOrderPricing(feeEditorCommand(review, { [`${review.shipments[0]!.shipmentId}:shipping`]: '28.00' }, '物流报价单'), admin);
    const result = await facts(orderId);
    expect(new Decimal(result.total).minus(before.total).toFixed(2)).toBe('28.00');
    expect(result.total).toBe(result.details);
  });

  it('100 个红卡盒未称重，标记到付再取消后快递费恢复待核，不按纸张重量估算', async () => {
    const orderId = await submittedOrder(1000, { packagingMode: 'BOX_RED_CARD' });
    const before = await facts(orderId);
    expect(before.shipments).toEqual([{ quantity: 1000, shipping: 'PENDING_AMOUNT', carton: '3.00' }]);
    await setOrderSfCollect(orderId, true, sales);
    expect(await shippingCharge(orderId, 1)).toMatchObject({ status: 'WAIVED', amount: '0.00' });
    await setOrderSfCollect(orderId, false, sales);
    expect(await shippingCharge(orderId, 1)).toEqual(pendingFreight);
    expect(await facts(orderId)).toEqual(before);
    expect(await db.order.findUniqueOrThrow({ where: { id: orderId } })).toMatchObject({ pricingStatus: 'PENDING_ADMIN_CONFIRMATION', quotedFeeCompleteness: 'EXCLUDES_MANUAL_ITEMS' });

    const { review, values } = await prefilledShipping(orderId);
    expect(values).toEqual(['']);
    await finalizeOrderPricing(feeEditorCommand(review, { [`${review.shipments[0]!.shipmentId}:shipping`]: '18.00' }, '按装盒后实重核定'), admin);
    const result = await facts(orderId);
    expect(new Decimal(result.total).minus(before.total).toFixed(2)).toBe('18.00');
    expect(result.total).toBe(result.details);
  });

  it('装盒工单分两票，只有已称重的一票在取消到付后自动计费', async () => {
    const orderId = await submittedOrder(1000, { packagingMode: 'BOX_TACTILE', unitsPerBag: 8, secondShipmentQuantity: 400 });
    await db.orderShipment.updateMany({ where: { orderId, sequence: 2 }, data: { weightKg: '5' } });
    await setOrderSfCollect(orderId, true, sales);
    await setOrderSfCollect(orderId, false, sales);
    expect(await shippingCharge(orderId, 1)).toEqual(pendingFreight);
    expect(await shippingCharge(orderId, 2)).toMatchObject({ status: 'ESTIMATED', amount: '8.80' });
    const result = await facts(orderId);
    expect(result.total).toBe(result.details);
  });

  it('取消到付不改动已核定的纸箱费及其说明', async () => {
    const orderId = await submittedOrder(2200);
    await split(orderId, 1, 1100, { packingMaterialFee: '3.00', overrideReason: '加固纸箱' });
    await setOrderSfCollect(orderId, true, sales);
    await setOrderSfCollect(orderId, false, sales);
    const carton = await db.orderCustomerCharge.findFirstOrThrow({ where: { orderId, businessKey: 'SHIPMENT:2:PACKING_MATERIAL' } });
    expect({ amount: carton.amount!.toFixed(2), overrideReason: carton.overrideReason }).toEqual({ amount: '3.00', overrideReason: '加固纸箱' });
    expect(await shippingCharge(orderId, 2)).toEqual(pendingFreight);
  });
});

type FreightEntry = { weightKg?: string; shippingFee?: string; reason?: string };

/** 与物流费用确认表单一致：各地址都提交省份、重量、快递费和说明，留空为 null。 */
async function fulfillmentCommand(orderId: string, entries: FreightEntry[], isSfCollect: boolean) {
  const shipments = await db.orderShipment.findMany({ where: { orderId }, orderBy: { sequence: 'asc' } });
  return { orderId, isSfCollect, shipments: shipments.map((shipment, index) => ({
    shipmentId: shipment.id, destinationProvince: shipment.destinationProvince,
    weightKg: entries[index]?.weightKg ?? shipment.weightKg?.toString() ?? null,
    shippingFee: entries[index]?.shippingFee ?? null, customerChargeOverrideReason: entries[index]?.reason ?? null,
  })) };
}

async function fulfillmentGuard(orderId: string) {
  const order = await db.order.findUniqueOrThrow({ where: { id: orderId } });
  return { expectedOrderRevision: order.revision, expectedEditVersion: order.editVersion, expectedWorkOrderVersion: order.workOrderVersion,
    expectedPriceRevision: order.priceRevision, idempotencyKey: randomUUID() };
}

async function confirmFulfillment(orderId: string, entries: FreightEntry[], isSfCollect = false) {
  const command = await fulfillmentCommand(orderId, entries, isSfCollect);
  const preview = await previewFulfillmentPricing(command, admin);
  return { preview, confirm: async () => finalizeFulfillmentPricing({ ...command, ...await fulfillmentGuard(orderId), previewToken: preview.previewToken }, admin) };
}

postgres.sequential('物流费用确认按整单总数量判断能否自动计费 · 真实数据库', { timeout: 60_000 }, () => {
  it('2,200 件到付分两票各 1,100 件，改寄付时须填写实际快递费和依据', async () => {
    const orderId = await submittedOrder(2200, { isSfCollect: true, secondShipmentQuantity: 1100 });
    const before = await facts(orderId);
    expect(before.shipments).toEqual([{ quantity: 1100, shipping: '0.00', carton: '7.00' }, { quantity: 1100, shipping: '0.00', carton: '0.00' }]);

    const blank = await confirmFulfillment(orderId, []);
    expect(blank.preview).toMatchObject({ canConfirm: false, newTotal: null, delta: null });
    expect(blank.preview.shipments.map((row) => row.shippingFee)).toEqual([null, null]);
    expect(blank.preview.issues).toEqual([1, 2].map((sequence) =>
      `地址 ${sequence} 快递费仍待确认：整单总数量超过 2000 个，改走物流，运费待定；请填写实际快递费及依据`));
    await expect(blank.confirm()).rejects.toThrow('整单总数量超过 2000 个');
    expect(await facts(orderId)).toEqual(before);

    const filled = await confirmFulfillment(orderId, [{ shippingFee: '15.00', reason: '物流报价单' }, { shippingFee: '16.00', reason: '物流报价单' }]);
    expect(filled.preview).toMatchObject({ canConfirm: true, delta: '31.00' });
    await filled.confirm();
    const result = await facts(orderId);
    expect(result.shipments).toEqual([{ quantity: 1100, shipping: '15.00', carton: '7.00' }, { quantity: 1100, shipping: '16.00', carton: '0.00' }]);
    expect(result.total).toBe(new Decimal(before.total).plus(31).toFixed(2));
    expect(result.total).toBe(result.details);
  });

  it('2,200 件寄付单更正一票重量并留空快递费时，不按单票件数自动计费', async () => {
    const orderId = await submittedOrder(2200, { secondShipmentQuantity: 1100 });
    const { review } = await prefilledShipping(orderId);
    const fees = Object.fromEntries(review.shipments.map((shipment, index) => [`${shipment.shipmentId}:shipping`, index === 0 ? '20.00' : '21.00']));
    await finalizeOrderPricing(feeEditorCommand(review, fees, '物流报价单'), admin);
    const before = await facts(orderId);
    const changed = await confirmFulfillment(orderId, [{}, { weightKg: '5' }]);
    expect(changed.preview.canConfirm).toBe(false);
    expect(changed.preview.shipments.map((row) => row.shippingFee)).toEqual(['20.00', null]);
    await expect(changed.confirm()).rejects.toThrow('整单总数量超过 2000 个');
    expect(await facts(orderId)).toEqual(before);
  });

  it('销售取消 2,200 件已确认工单的到付时，两票快递费都转为待核', async () => {
    const orderId = await submittedOrder(2200, { isSfCollect: true, secondShipmentQuantity: 1100 });
    const before = await facts(orderId);
    await setOrderSfCollect(orderId, false, sales, [], await fulfillmentGuard(orderId));
    const result = await facts(orderId);
    expect(result.shipments.map((row) => row.shipping)).toEqual(['PENDING_AMOUNT', 'PENDING_AMOUNT']);
    expect(result.shipments.map((row) => row.carton)).toEqual(['7.00', '0.00']);
    expect(result.total).toBe(before.total);
  });

  it('1,000 件分两票时仍按各票重量自动计算，纸箱费不变', async () => {
    const orderId = await submittedOrder(1000, { isSfCollect: true, secondShipmentQuantity: 500 });
    const before = await facts(orderId);
    const changed = await confirmFulfillment(orderId, [{}, { weightKg: '5' }]);
    expect(changed.preview).toMatchObject({ canConfirm: true, delta: '14.60' });
    await changed.confirm();
    const result = await facts(orderId);
    expect(result.shipments).toEqual([{ quantity: 500, shipping: '5.80', carton: '3.00' }, { quantity: 500, shipping: '8.80', carton: '0.00' }]);
    expect(result.total).toBe(new Decimal(before.total).plus('14.60').toFixed(2));
    expect(result.total).toBe(result.details);
  });
});

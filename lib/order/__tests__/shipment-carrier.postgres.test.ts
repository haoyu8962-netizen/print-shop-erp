import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { Role } from '@/generated/prisma/enums';
import { db } from '@/lib/db';
import { setOrderSfCollect } from '@/lib/order';
import { publishProductionDispatch } from '@/lib/production/dispatch';
import { currentDispatchTargets } from '@/lib/production/dispatch-targets';
import { finalizeFulfillmentPricing, previewFulfillmentPricing } from '../fulfillment-pricing';
import { buildPrintHtml } from '../print-html';
import { getOrderForPrint } from '../print-view';
import { getSalesOrderDetailById } from '../sales-detail-query';
import { getSalesOrderByOrderNo } from '../sales-list-query';
import { registerShipment } from '../shipment-registration';
import type { ShipmentRegistrationInput } from '../shipment-registration-schema';
import { createExternalDraft, createFixtureUser, disposableDatabase, submitWithLatestQuote, type FixtureActor } from './fixtures/external-order';

vi.mock('server-only', () => ({}));
vi.mock('@/lib/notification/dispatch', () => ({ dispatchNotification: vi.fn(), enqueueNotificationInTransaction: vi.fn() }));

const postgres = disposableDatabase ? describe : describe.skip;
const prefix = `shipment_carrier_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
let admin: FixtureActor;
let sales: FixtureActor;
let worker: FixtureActor;

beforeAll(async () => {
  if (!disposableDatabase) return;
  admin = await createFixtureUser(`${prefix}_admin`, Role.ADMIN, '物流公司管理员');
  sales = await createFixtureUser(`${prefix}_sales`, Role.SALES, '物流公司销售');
  worker = await createFixtureUser(`${prefix}_worker`, Role.WORKER, '物流公司师傅');
});

/** 建单并提交，各地址平分件数；超过 2,000 件时提交后停在待核价。 */
async function submittedOrder(options: { quantity?: number; isSfCollect?: boolean } = {}) {
  const quantity = options.quantity ?? 1000;
  const orderId = await createExternalDraft(sales, { quantity, unitsPerBag: 10, isSfCollect: options.isSfCollect, secondShipmentQuantity: quantity / 2 });
  await submitWithLatestQuote(orderId, sales);
  return orderId;
}

/** 已下发的工单；第一票确认发货时按计划数量登记完工。 */
async function releasedOrder(isSfCollect = false) {
  const orderId = await submittedOrder({ isSfCollect });
  const order = await db.order.findUniqueOrThrow({ where: { id: orderId } });
  const { targets } = await currentDispatchTargets(db, orderId);
  await publishProductionDispatch({ requestKey: randomUUID(), orders: [{ id: orderId, revision: order.revision, version: order.workOrderVersion,
    assignments: Object.fromEntries(targets.map((target) => [target.key, worker.id])) }] }, admin);
  return orderId;
}

const readOrder = (orderId: string) => db.order.findUniqueOrThrow({ where: { id: orderId }, include: { shipments: { orderBy: { sequence: 'asc' } } } });

type Registration = Partial<Pick<ShipmentRegistrationInput, 'trackingNo' | 'carrierCode' | 'carrierName' | 'confirm'>>;

async function register(orderId: string, sequence: number, logistics: Registration) {
  const order = await readOrder(orderId);
  const shipment = order.shipments[sequence - 1]!;
  return registerShipment({ orderId, shipmentId: shipment.id, expectedVersion: shipment.registrationVersion, expectedRevision: order.revision, expectedEditVersion: order.editVersion,
    expectedWorkOrderVersion: order.workOrderVersion, expectedPriceRevision: order.priceRevision, idempotencyKey: randomUUID(),
    trackingNo: '', carrierCode: '', carrierName: '', confirm: false, ...logistics }, admin);
}

const guardOf = (order: Awaited<ReturnType<typeof readOrder>>) => ({ expectedOrderRevision: order.revision, expectedEditVersion: order.editVersion,
  expectedWorkOrderVersion: order.workOrderVersion, expectedPriceRevision: order.priceRevision, idempotencyKey: randomUUID() });

/** 在「物流费用确认」中更正第二票重量；可同时改变配送方式。 */
async function confirmSecondWeight(orderId: string, weightKg: string, isSfCollect = false) {
  const order = await readOrder(orderId);
  const command = { orderId, isSfCollect, shipments: order.shipments.map((shipment, index) => ({ shipmentId: shipment.id, destinationProvince: shipment.destinationProvince,
    weightKg: index === 1 ? weightKg : shipment.weightKg?.toString() ?? '3', shippingFee: null, customerChargeOverrideReason: null })) };
  const { previewToken } = await previewFulfillmentPricing(command, admin);
  return finalizeFulfillmentPricing({ ...command, ...guardOf(order), previewToken }, admin);
}

const switchSfCollect = async (orderId: string, isSfCollect: boolean, actor = sales) =>
  setOrderSfCollect(orderId, isSfCollect, actor, [], guardOf(await readOrder(orderId)));

const logisticsOf = async (orderId: string) => (await readOrder(orderId)).shipments.map((shipment) => ({
  carrierCode: shipment.carrierCode, carrierName: shipment.carrierName, trackingNo: shipment.trackingNo, registrationVersion: shipment.registrationVersion, status: shipment.status,
}));

/** 销售详情、销售列表和打印件各自显示的物流公司；列表只列出已有单号的地址。 */
async function displayedCarriers(orderId: string) {
  const { orderNo } = await readOrder(orderId);
  const [detail, row, print] = await Promise.all([getSalesOrderDetailById(sales, orderId), getSalesOrderByOrderNo(sales, orderNo), getOrderForPrint(orderId, admin, 'http://127.0.0.1')]);
  const html = await buildPrintHtml(print!, { factoryName: '测试工厂' });
  return {
    detail: detail!.shipments.map((shipment) => shipment.carrier),
    list: row!.shipments.map((shipment) => `${shipment.carrier} ${shipment.trackingNo}`),
    print: [...html.matchAll(/<div class="who">(.*?)<\/div>/g)].map((match) => match[1]!.replace(/<[^>]+>/g, '').split(' · ')[2]),
  };
}

const planned = (carrierCode: 'ZTO' | 'SF') => ({ carrierCode, carrierName: null, trackingNo: null, registrationVersion: 0, status: 'PLANNED' });

// 每个用例都走完建单、提交、下发、发货与费用更正的真实事务，单独放宽时限。
postgres.sequential('费用更正与切换配送方式不改动已登记的物流公司 · 真实数据库', { timeout: 60_000 }, () => {
  it('首票用顺丰寄付发货后，更正第二票重量只改费用', async () => {
    const orderId = await releasedOrder();
    await register(orderId, 1, { trackingNo: 'SF1001', carrierCode: 'SF', confirm: true });
    const before = await readOrder(orderId);
    const expected = [{ carrierCode: 'SF', carrierName: null, trackingNo: 'SF1001', registrationVersion: 1, status: 'SHIPPED' }, planned('ZTO')];
    expect(await logisticsOf(orderId)).toEqual(expected);

    await confirmSecondWeight(orderId, '5');
    const after = await readOrder(orderId);
    expect(after.totalAmount.minus(before.totalAmount).toFixed(2)).toBe('3.00');
    expect(await logisticsOf(orderId)).toEqual(expected);
    expect(await displayedCarriers(orderId)).toEqual({ detail: ['顺丰', '中通'], list: ['顺丰 SF1001'], print: ['顺丰', '中通'] });
  });

  it('首票只保存了其他物流公司和单号、尚未发货时，更正费用也保留登记内容', async () => {
    const orderId = await submittedOrder();
    await register(orderId, 1, { trackingNo: 'DB2002', carrierCode: 'OTHER', carrierName: '德邦快递' });
    await confirmSecondWeight(orderId, '5');
    expect(await logisticsOf(orderId)).toEqual([{ carrierCode: 'OTHER', carrierName: '德邦快递', trackingNo: 'DB2002', registrationVersion: 1, status: 'PLANNED' }, planned('ZTO')]);
    expect(await displayedCarriers(orderId)).toEqual({ detail: ['德邦快递', '中通'], list: ['德邦快递 DB2002'], print: ['德邦快递', '中通'] });
  });

  it('只更正费用时，尚未填写单号的地址也保留管理员选择的物流公司', async () => {
    const orderId = await submittedOrder();
    await register(orderId, 1, { carrierCode: 'SF' });
    await confirmSecondWeight(orderId, '5');
    expect((await logisticsOf(orderId))[0]).toMatchObject({ carrierCode: 'SF', registrationVersion: 1 });
  });

  it('首票用中通发货后改为到付，首票仍为中通，未发货地址改为顺丰，取消到付后恢复中通', async () => {
    const orderId = await releasedOrder();
    await register(orderId, 1, { trackingNo: 'ZT3003', carrierCode: 'ZTO', confirm: true });
    const shipped = { carrierCode: 'ZTO', carrierName: null, trackingNo: 'ZT3003', registrationVersion: 1, status: 'SHIPPED' };
    await switchSfCollect(orderId, true);
    expect(await logisticsOf(orderId)).toEqual([shipped, planned('SF')]);
    expect(await displayedCarriers(orderId)).toEqual({ detail: ['中通', '顺丰'], list: ['中通 ZT3003'], print: ['中通', '顺丰到付'] });

    await switchSfCollect(orderId, false);
    expect(await logisticsOf(orderId)).toEqual([shipped, planned('ZTO')]);
  });

  it('首票按到付用顺丰发货后改为寄付，首票仍为顺丰，未发货地址改为中通', async () => {
    const orderId = await releasedOrder(true);
    await register(orderId, 1, { trackingNo: 'SF4004', carrierCode: 'SF', confirm: true });
    await confirmSecondWeight(orderId, '5');
    expect(await logisticsOf(orderId)).toEqual([{ carrierCode: 'SF', carrierName: null, trackingNo: 'SF4004', registrationVersion: 1, status: 'SHIPPED' }, planned('ZTO')]);
    expect((await displayedCarriers(orderId)).print).toEqual(['顺丰', '中通']);
  });

  it('待核价工单切换配送方式时，已有单号的地址不变，未登记的地址跟随配送方式', async () => {
    const orderId = await submittedOrder({ quantity: 2200 });
    await register(orderId, 1, { trackingNo: 'DB5005', carrierCode: 'OTHER', carrierName: '德邦快递' });
    const registered = { carrierCode: 'OTHER', carrierName: '德邦快递', trackingNo: 'DB5005', registrationVersion: 1, status: 'PLANNED' };
    await switchSfCollect(orderId, true);
    expect(await logisticsOf(orderId)).toEqual([registered, planned('SF')]);
    await switchSfCollect(orderId, false);
    expect(await logisticsOf(orderId)).toEqual([registered, planned('ZTO')]);
  });

  it('保存过但没有单号和面单的地址，切换配送方式后改用对应的物流公司并清除原名称', async () => {
    const orderId = await submittedOrder();
    await register(orderId, 1, { carrierCode: 'OTHER', carrierName: '德邦快递' });
    await switchSfCollect(orderId, true);
    expect((await logisticsOf(orderId))[0]).toEqual({ carrierCode: 'SF', carrierName: null, trackingNo: null, registrationVersion: 1, status: 'PLANNED' });
  });

  it('到付工单可更正已发货中通地址的单号，改用其他物流公司仍须先更正物流费用', async () => {
    const orderId = await releasedOrder();
    await register(orderId, 1, { trackingNo: 'ZT6006', carrierCode: 'ZTO', confirm: true });
    await switchSfCollect(orderId, true);
    await register(orderId, 1, { trackingNo: 'ZT6007', carrierCode: 'ZTO' });
    await expect(register(orderId, 1, { trackingNo: 'ZT6007', carrierCode: 'OTHER', carrierName: '德邦快递' })).rejects.toThrow('本单为顺丰到付');
    expect((await logisticsOf(orderId))[0]).toEqual({ carrierCode: 'ZTO', carrierName: null, trackingNo: 'ZT6007', registrationVersion: 2, status: 'SHIPPED' });
    await register(orderId, 1, { trackingNo: 'SF6008', carrierCode: 'SF' });
    expect((await logisticsOf(orderId))[0]).toMatchObject({ carrierCode: 'SF', trackingNo: 'SF6008', registrationVersion: 3 });
  });
});

import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { Role } from '@/generated/prisma/enums';
import { db } from '@/lib/db';
import { publishProductionDispatch } from '@/lib/production/dispatch';
import { currentDispatchTargets } from '@/lib/production/dispatch-targets';
import { finalizeFulfillmentPricing, previewFulfillmentPricing } from '../fulfillment-pricing';
import { hasLogisticsChargeRows, orderBillsLogistics } from '../settlement';
import { registerShipment } from '../shipment-registration';
import { shipmentsMissingBillableWeight } from '../shipment-weight';
import { confirmProofTotal, createExternalDraft, createFixtureUser, createSampleShipmentDraft, disposableDatabase, submitWithLatestQuote, type FixtureActor } from './fixtures/external-order';

vi.mock('server-only', () => ({}));
vi.mock('@/lib/notification/dispatch', () => ({ dispatchNotification: vi.fn(), enqueueNotificationInTransaction: vi.fn() }));

const postgres = disposableDatabase ? describe : describe.skip;
const prefix = `shipment_weight_${randomUUID().replaceAll('-', '').slice(0, 12)}`;

postgres.sequential('确认发货所需的计费重量 · 真实数据库', { timeout: 60_000 }, () => {
  let admin: FixtureActor;
  let sales: FixtureActor;
  let worker: FixtureActor;
  beforeAll(async () => {
    admin = await createFixtureUser(`${prefix}_admin`, Role.ADMIN, '重量管理员');
    sales = await createFixtureUser(`${prefix}_sales`, Role.SALES, '重量销售');
    worker = await createFixtureUser(`${prefix}_worker`, Role.WORKER, '重量师傅');
  });

  const readOrder = (orderId: string) => db.order.findUniqueOrThrow({ where: { id: orderId },
    include: { shipments: { orderBy: { sequence: 'asc' } }, customerCharges: { include: { category: true } } } });

  /** 与工单详情页相同的判断。 */
  async function missing(orderId: string) {
    const order = await readOrder(orderId);
    const billsLogistics = orderBillsLogistics({ settlementType: order.settlementType, purpose: order.purpose, hasLogisticsRows: hasLogisticsChargeRows(order.customerCharges) });
    return shipmentsMissingBillableWeight({ billsLogistics, isSfCollect: order.isSfCollect }, order.shipments).map((row) => row.sequence);
  }
  async function release(orderId: string) {
    const order = await readOrder(orderId);
    const { targets } = await currentDispatchTargets(db, orderId);
    await publishProductionDispatch({ requestKey: randomUUID(), orders: [{ id: orderId, revision: order.revision, version: order.workOrderVersion,
      assignments: Object.fromEntries(targets.map((target) => [target.key, worker.id])) }] }, admin);
  }
  async function ship(orderId: string, sequence: number) {
    const order = await readOrder(orderId);
    const shipment = order.shipments[sequence - 1]!;
    return registerShipment({ orderId, shipmentId: shipment.id, expectedVersion: shipment.registrationVersion, expectedRevision: order.revision, expectedEditVersion: order.editVersion,
      expectedWorkOrderVersion: order.workOrderVersion, expectedPriceRevision: order.priceRevision, idempotencyKey: randomUUID(),
      trackingNo: `WEIGHT-${sequence}`, carrierCode: order.isSfCollect ? 'SF' : 'ZTO', carrierName: '', confirm: true }, admin);
  }
  async function fillWeights(orderId: string, weights: Array<string | null>) {
    const order = await readOrder(orderId);
    const command = { orderId, isSfCollect: false, shipments: order.shipments.map((row, index) => ({ shipmentId: row.id, destinationProvince: row.destinationProvince,
      weightKg: weights[index] ?? null, shippingFee: null, customerChargeOverrideReason: null })) };
    const { previewToken } = await previewFulfillmentPricing(command, admin);
    await finalizeFulfillmentPricing({ ...command, previewToken, expectedOrderRevision: order.revision, expectedEditVersion: order.editVersion,
      expectedWorkOrderVersion: order.workOrderVersion, expectedPriceRevision: order.priceRevision, idempotencyKey: randomUUID() }, admin);
  }
  async function external(input: Partial<Parameters<typeof createExternalDraft>[1]> = {}) {
    const orderId = await createExternalDraft(sales, { quantity: 1000, unitsPerBag: 10, ...input });
    await submitWithLatestQuote(orderId, sales);
    return orderId;
  }

  it('寄付工单缺重量时提示与服务端拦截一致，错误写明地址和填写位置，补齐后可以发货', async () => {
    const orderId = await external();
    await release(orderId);
    expect(await missing(orderId)).toEqual([1]);
    await expect(ship(orderId, 1)).rejects.toThrow('地址 1 还没有承运商最终计费重量，请先在“更正物流费用”中填写，再确认发货');

    await fillWeights(orderId, ['3']);
    expect(await missing(orderId)).toEqual([]);
    await ship(orderId, 1);
    expect((await readOrder(orderId)).status).toBe('SETTLED');
  });

  it('多地址工单前几票可以先发，最后一票须补齐全部地址的重量，包括已发货的地址', async () => {
    const orderId = await external({ secondShipmentQuantity: 500 });
    await release(orderId);
    expect(await missing(orderId)).toEqual([1, 2]);
    await ship(orderId, 1);
    expect((await readOrder(orderId)).shipments.map((row) => row.status)).toEqual(['SHIPPED', 'PLANNED']);
    expect(await missing(orderId)).toEqual([1, 2]);
    await expect(ship(orderId, 2)).rejects.toThrow('地址 1、2 还没有承运商最终计费重量');

    await fillWeights(orderId, ['2', '3']);
    expect(await missing(orderId)).toEqual([]);
    await ship(orderId, 2);
    expect((await readOrder(orderId)).status).toBe('SETTLED');
  });

  it.each<[string, () => Promise<string>]>([
    ['顺丰到付', () => external({ isSfCollect: true })],
    ['打样', async () => { const id = await external({ purpose: 'PROOF' }); await confirmProofTotal(id, admin, '88.00'); return id; }],
    ['寄样', async () => { const id = await createSampleShipmentDraft(sales); await submitWithLatestQuote(id, sales); return id; }],
    ['寄样到付', async () => { const id = await createSampleShipmentDraft(sales, true); await submitWithLatestQuote(id, sales); return id; }],
  ])('%s不提示计费重量，服务端也不拦截', async (_name, create) => {
    const orderId = await create();
    if ((await readOrder(orderId)).purpose !== 'SAMPLE_SHIPMENT') await release(orderId);
    expect(await missing(orderId)).toEqual([]);
    await ship(orderId, 1);
    expect((await readOrder(orderId)).shipments[0]!.status).toBe('SHIPPED');
  });
});

describe('免费工单', () => {
  it('不计物流费，缺重量不提示', () => {
    const billsLogistics = orderBillsLogistics({ settlementType: 'NO_CHARGE', purpose: 'STANDARD', hasLogisticsRows: false });
    expect(shipmentsMissingBillableWeight({ billsLogistics, isSfCollect: false }, [{ weightKg: null }])).toEqual([]);
  });
});

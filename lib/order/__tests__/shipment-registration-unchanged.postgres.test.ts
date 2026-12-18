import { randomUUID } from 'node:crypto';
import sharp from 'sharp';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { Role } from '@/generated/prisma/enums';
import { db } from '@/lib/db';
import { publishProductionDispatch } from '@/lib/production/dispatch';
import { currentDispatchTargets } from '@/lib/production/dispatch-targets';
import { addOrderShipment } from '../add-shipment';
import type { AddOrderShipmentInput } from '../add-shipment-schema';
import { registerShipment } from '../shipment-registration';
import type { ShipmentRegistrationInput } from '../shipment-registration-schema';
import { createExternalDraft, createFixtureUser, disposableDatabase, submitWithLatestQuote, type FixtureActor } from './fixtures/external-order';

vi.mock('server-only', () => ({}));
vi.mock('@/lib/notification/dispatch', () => ({ dispatchNotification: vi.fn(), enqueueNotificationInTransaction: vi.fn() }));

const postgres = disposableDatabase ? describe : describe.skip;
const prefix = `shipment_same_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
let admin: FixtureActor;
let sales: FixtureActor;
let worker: FixtureActor;

beforeAll(async () => {
  if (!disposableDatabase) return;
  admin = await createFixtureUser(`${prefix}_admin`, Role.ADMIN, '登记管理员');
  sales = await createFixtureUser(`${prefix}_sales`, Role.SALES, '登记销售');
  worker = await createFixtureUser(`${prefix}_worker`, Role.WORKER, '登记师傅');
});

async function submittedOrder(isSfCollect = false) {
  const orderId = await createExternalDraft(sales, { quantity: 1000, unitsPerBag: 10, isSfCollect });
  await submitWithLatestQuote(orderId, sales);
  return orderId;
}

const readOrder = (orderId: string) => db.order.findUniqueOrThrow({ where: { id: orderId }, include: { items: true, shipments: { orderBy: { sequence: 'asc' }, include: { labels: true } } } });
const registrationLogs = (orderId: string) => db.orderLog.count({ where: { orderId, action: 'SHIPMENT_REGISTERED' } });

type Logistics = Partial<Pick<ShipmentRegistrationInput, 'trackingNo' | 'carrierCode' | 'carrierName' | 'confirm'>>;

/** 登记第一个地址；未指定的内容沿用页面带出的已保存资料。 */
async function register(orderId: string, logistics: Logistics = {}, photo?: Uint8Array) {
  const order = await readOrder(orderId);
  const shipment = order.shipments[0]!;
  return registerShipment({ orderId, shipmentId: shipment.id, expectedVersion: shipment.registrationVersion, expectedRevision: order.revision, expectedEditVersion: order.editVersion,
    expectedWorkOrderVersion: order.workOrderVersion, expectedPriceRevision: order.priceRevision, idempotencyKey: randomUUID(),
    trackingNo: shipment.trackingNo ?? '', carrierCode: (shipment.carrierCode ?? '') as ShipmentRegistrationInput['carrierCode'], carrierName: shipment.carrierName ?? '', confirm: false, ...logistics }, admin, photo);
}

async function splitHalf(orderId: string) {
  const order = await readOrder(orderId);
  const input: AddOrderShipmentInput = { orderId, sourceShipmentId: order.shipments[0]!.id,
    expectedRevision: order.revision, expectedEditVersion: order.editVersion, expectedWorkOrderVersion: order.workOrderVersion, expectedPriceRevision: order.priceRevision,
    receiverName: '分货收件人', receiverPhone: '13900139000', receiverAddress: '广东省广州市测试路2号', destinationProvince: '广东',
    lines: [{ orderItemId: order.items[0]!.id, quantity: 500 }] };
  const preview = (await addOrderShipment(input, admin, 'preview'))!;
  await addOrderShipment({ ...input, previewToken: preview.token }, admin, 'save');
}

// 建单、提交、登记与分货都走真实事务，单独放宽时限。
postgres.sequential('原样保存物流资料 · 真实数据库', { timeout: 60_000 }, () => {
  it.each([['寄付', false], ['顺丰到付', true]] as const)('%s工单的唯一地址原样保存后不算已登记，仍可分货', async (_name, isSfCollect) => {
    const orderId = await submittedOrder(isSfCollect);
    const before = await readOrder(orderId);
    expect(before.shipments).toMatchObject([{ carrierCode: isSfCollect ? 'SF' : 'ZTO', trackingNo: null, registrationVersion: 0 }]);

    expect(await register(orderId)).toMatchObject({ unchanged: true, completed: false });
    expect(await register(orderId, { trackingNo: '  ', carrierName: '已隐藏的名称' })).toMatchObject({ unchanged: true });
    expect(await readOrder(orderId)).toEqual(before);
    expect(await registrationLogs(orderId)).toBe(0);

    await splitHalf(orderId);
    expect((await readOrder(orderId)).shipments).toHaveLength(2);
  });

  it('改过物流公司、单号或添加面单后算已登记，不能再分货；之后原样保存不再增加记录', async () => {
    const photo = new Uint8Array(await sharp({ create: { width: 20, height: 20, channels: 3, background: 'white' } }).png().toBuffer());
    for (const [logistics, image] of [[{ carrierCode: 'SF' }], [{ trackingNo: 'ZT1001' }], [{ carrierCode: 'OTHER', carrierName: '德邦快递' }], [{}, photo]] as Array<[Logistics, Uint8Array?]>) {
      const orderId = await submittedOrder();
      const initial = await readOrder(orderId);
      expect(await register(orderId, logistics, image)).not.toHaveProperty('unchanged');
      const registered = await readOrder(orderId);
      expect(registered.shipments[0]).toMatchObject({ registrationVersion: 1, ...logistics });
      expect(registered.shipments[0]!.labels).toHaveLength(image ? 1 : 0);
      expect(registered.revision).toBe(initial.revision + 1);
      await expect(splitHalf(orderId)).rejects.toThrow('该地址已登记物流');

      expect(await register(orderId)).toMatchObject({ unchanged: true });
      expect(await readOrder(orderId)).toEqual(registered);
      expect(await registrationLogs(orderId)).toBe(1);
    }
  });

  it('按旧页面原样保存时仍提示刷新，不会报告没有变化', async () => {
    const orderId = await submittedOrder();
    const order = await readOrder(orderId);
    await register(orderId, { trackingNo: 'ZT2002' });
    await expect(registerShipment({ orderId, shipmentId: order.shipments[0]!.id, expectedVersion: 0, expectedRevision: order.revision, expectedEditVersion: order.editVersion,
      expectedWorkOrderVersion: order.workOrderVersion, expectedPriceRevision: order.priceRevision, idempotencyKey: randomUUID(), trackingNo: '', carrierCode: 'ZTO', carrierName: '', confirm: false }, admin))
      .rejects.toThrow('工单已被修改，请刷新后重新登记');
  });

  it('资料已经保存过时，仍可直接确认发货', async () => {
    const orderId = await createExternalDraft(sales, { quantity: 1000, unitsPerBag: 10, secondShipmentQuantity: 500 });
    await submitWithLatestQuote(orderId, sales);
    const order = await readOrder(orderId);
    const { targets } = await currentDispatchTargets(db, orderId);
    await publishProductionDispatch({ requestKey: randomUUID(), orders: [{ id: orderId, revision: order.revision, version: order.workOrderVersion,
      assignments: Object.fromEntries(targets.map((target) => [target.key, worker.id])) }] }, admin);
    await register(orderId, { trackingNo: 'ZT3003' });
    expect(await register(orderId, { confirm: true })).not.toHaveProperty('unchanged');
    const shipped = await readOrder(orderId);
    expect(shipped.shipments).toMatchObject([{ status: 'SHIPPED', trackingNo: 'ZT3003', registrationVersion: 2 }, { status: 'PLANNED', registrationVersion: 0 }]);

    expect(await register(orderId)).toMatchObject({ unchanged: true, completed: false });
    expect(await readOrder(orderId)).toEqual(shipped);
  });
});

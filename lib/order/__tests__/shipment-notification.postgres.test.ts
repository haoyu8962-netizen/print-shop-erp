import { randomUUID } from 'node:crypto';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Role } from '@/generated/prisma/enums';
import { db } from '@/lib/db';
import { notify } from '@/lib/notification/notify';
import { publishProductionDispatch } from '@/lib/production/dispatch';
import { currentDispatchTargets } from '@/lib/production/dispatch-targets';
import { registerShipment } from '../shipment-registration';
import { createExternalDraft, createFixtureUser, disposableDatabase, submitWithLatestQuote, type FixtureActor } from './fixtures/external-order';

vi.mock('server-only', () => ({}));
vi.mock('@/lib/notification/notify', async (original) => ({ ...await original<typeof import('@/lib/notification/notify')>(), notify: vi.fn() }));

const postgres = disposableDatabase ? describe : describe.skip;
const prefix = `shipment_notice_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
let admin: FixtureActor;
let sales: FixtureActor;
let worker: FixtureActor;

beforeAll(async () => {
  if (!disposableDatabase) return;
  admin = await createFixtureUser(`${prefix}_admin`, Role.ADMIN, '发货通知管理员');
  sales = await createFixtureUser(`${prefix}_sales`, Role.SALES, '发货通知销售');
  worker = await createFixtureUser(`${prefix}_worker`, Role.WORKER, '发货通知师傅');
});
beforeEach(() => vi.mocked(notify).mockReset());
afterEach(() => vi.unstubAllEnvs());

/** 两个地址各一半、已下发的顺丰到付工单。 */
async function releasedOrder() {
  const orderId = await createExternalDraft(sales, { quantity: 1000, unitsPerBag: 10, isSfCollect: true, secondShipmentQuantity: 500 });
  await submitWithLatestQuote(orderId, sales);
  const order = await db.order.findUniqueOrThrow({ where: { id: orderId } });
  const { targets } = await currentDispatchTargets(db, orderId);
  await publishProductionDispatch({ requestKey: randomUUID(), orders: [{ id: orderId, revision: order.revision, version: order.workOrderVersion,
    assignments: Object.fromEntries(targets.map((target) => [target.key, worker.id])) }] }, admin);
  return orderId;
}

async function confirmShipment(orderId: string, sequence: number, trackingNo: string) {
  const order = await db.order.findUniqueOrThrow({ where: { id: orderId }, include: { shipments: true } });
  const shipment = order.shipments.find((row) => row.sequence === sequence)!;
  return registerShipment({ orderId, shipmentId: shipment.id, expectedVersion: shipment.registrationVersion, expectedRevision: order.revision, expectedEditVersion: order.editVersion,
    expectedWorkOrderVersion: order.workOrderVersion, expectedPriceRevision: order.priceRevision, idempotencyKey: randomUUID(),
    trackingNo, carrierCode: 'SF', carrierName: '', confirm: true }, admin);
}

/** 即时通知取交给发送函数的内容，持久队列取已入队任务的内容。 */
async function shippedNotices(orderId: string) {
  const immediate = vi.mocked(notify).mock.calls
    .filter(([event, payload]) => event === 'ORDER_SHIPPED' && (payload as { orderId: string }).orderId === orderId)
    .map(([, payload]) => payload);
  const jobs = await db.backgroundJob.findMany({ where: { dedupeKey: `notification:ORDER_SHIPPED:${orderId}` } });
  return { immediate, queued: jobs.map((job) => (job.payload as { payload: unknown }).payload) };
}

// 建单、提交、下发与两次发货都走真实事务，单独放宽时限。
postgres.sequential('多地址发货通知统一使用首个地址的运单号 · 真实数据库', { timeout: 60_000 }, () => {
  it.each([
    ['先发地址一', [1, 2]],
    ['先发地址二', [2, 1]],
  ])('%s时，即时通知与队列通知内容相同，并与工单主运单号一致', async (_name, sequences) => {
    for (const mode of ['inline', 'durable'] as const) {
      vi.stubEnv('BACKGROUND_JOBS_MODE', mode);
      const orderId = await releasedOrder();
      expect((await confirmShipment(orderId, sequences[0]!, `SF-NOTICE-${sequences[0]}`)).completed).toBe(false);
      expect(await shippedNotices(orderId)).toEqual({ immediate: [], queued: [] });
      expect((await confirmShipment(orderId, sequences[1]!, `SF-NOTICE-${sequences[1]}`)).completed).toBe(true);

      const order = await db.order.findUniqueOrThrow({ where: { id: orderId } });
      expect(order).toMatchObject({ status: 'SETTLED', trackingNo: 'SF-NOTICE-1' });
      const notice = { orderId, orderNo: order.orderNo, trackingNo: 'SF-NOTICE-1' };
      expect(await shippedNotices(orderId), mode).toEqual(mode === 'inline' ? { immediate: [notice], queued: [] } : { immediate: [], queued: [notice] });
    }
  });
});

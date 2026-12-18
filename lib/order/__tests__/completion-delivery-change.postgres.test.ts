import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Role } from '@/generated/prisma/enums';
import { db } from '@/lib/db';
import type { NotificationPayloadFor } from '@/lib/notification/events';
import { notify } from '@/lib/notification/notify';
import { registerProductionCompletion } from '@/lib/production/completion-registration';
import { publishProductionDispatch } from '@/lib/production/dispatch';
import { currentDispatchTargets } from '@/lib/production/dispatch-targets';
import { createOrderChangeRequest, previewOrderCancellationSettlement, previewOrderChangeRequestPricing, reviewOrderChangeRequest } from '../change-request';
import { createExternalDraft, createFixtureUser, disposableDatabase, submitWithLatestQuote, type FixtureActor } from './fixtures/external-order';

vi.mock('server-only', () => ({}));
vi.mock('@/lib/notification/dispatch', () => ({ dispatchNotification: vi.fn(), enqueueNotificationInTransaction: vi.fn() }));

const postgres = disposableDatabase ? describe : describe.skip;
const prefix = `completion_change_${randomUUID().replaceAll('-', '').slice(0, 16)}`;

postgres.sequential('完工通知排队期间修改工单 · 真实数据库', { timeout: 30_000 }, () => {
  let admin: FixtureActor;
  let sales: FixtureActor;
  let worker: FixtureActor & { role: 'WORKER' };
  let channelId: string;
  let originalRule: { isActive: boolean; channelIds: string[] };

  beforeAll(async () => {
    admin = await createFixtureUser(`${prefix}_admin`, Role.ADMIN, '完工通知管理员');
    sales = await createFixtureUser(`${prefix}_sales`, Role.SALES, '完工通知销售');
    worker = await createFixtureUser(`${prefix}_worker`, Role.WORKER, '完工通知师傅') as typeof worker;
    originalRule = await db.notificationRule.findUniqueOrThrow({ where: { eventType: 'ORDER_COMPLETED' }, select: { isActive: true, channelIds: true } });
    channelId = (await db.notificationChannel.create({ data: { channelKey: prefix, channelName: '完工通知测试群', webhookUrl: 'https://notification.invalid/test' } })).id;
    await db.notificationRule.update({ where: { eventType: 'ORDER_COMPLETED' }, data: { isActive: true, channelIds: [channelId] } });
  });
  afterAll(async () => {
    if (!channelId) return;
    await db.notificationRule.update({ where: { eventType: 'ORDER_COMPLETED' }, data: originalRule });
    await db.notificationLog.deleteMany({ where: { channelId } });
    await db.notificationChannel.delete({ where: { id: channelId } });
  });
  // 完工通知只有在持久任务模式下才写入任务表。
  beforeEach(() => {
    vi.stubEnv('BACKGROUND_JOBS_MODE', 'durable');
    return () => vi.unstubAllEnvs();
  });

  async function completedOrder() {
    const orderId = await createExternalDraft(sales, { quantity: 1000, unitsPerBag: 10, isSfCollect: true });
    await submitWithLatestQuote(orderId, sales);
    const ready = await db.order.findUniqueOrThrow({ where: { id: orderId } });
    const { targets } = await currentDispatchTargets(db, orderId);
    await publishProductionDispatch({ requestKey: randomUUID(), orders: [{ id: orderId, revision: ready.revision, version: ready.workOrderVersion,
      assignments: Object.fromEntries(targets.map((target) => [target.key, worker.id])) }] }, admin);
    for (const job of await db.productionJob.findMany({ where: { orderId } })) {
      await registerProductionCompletion({ jobId: job.id, revision: job.revision, quantity: '1000', mode: 'COMPLETE', reason: '' }, worker);
    }
    const order = await db.order.findUniqueOrThrow({ where: { id: orderId } });
    expect(order).toMatchObject({ status: 'PACKING', completedAt: expect.any(Date) });
    return orderId;
  }
  const completionJobs = (orderId: string) => db.backgroundJob.findMany({
    where: { dedupeKey: { startsWith: `notification:ORDER_COMPLETED:${orderId}` } }, orderBy: { createdAt: 'asc' },
  });
  const jobStates = async (orderId: string) => (await completionJobs(orderId)).map((job) => [job.dedupeKey.split(':').at(-1), job.status, job.lastErrorCode]);

  async function change(orderId: string, input: { promisedDate: string } | { quantity: number }) {
    const order = await db.order.findUniqueOrThrow({ where: { id: orderId }, include: { items: true } });
    const request = await createOrderChangeRequest({
      orderId, expectedRevision: order.revision, expectedWorkOrderVersion: order.workOrderVersion, type: 'MODIFY', reason: '客户调整',
      ...('promisedDate' in input
        ? { modifyKind: 'DUE_DATE' as const, items: [], promisedDate: new Date(`${input.promisedDate}T00:00:00.000Z`) }
        : { modifyKind: 'QTY' as const, items: [{ operation: 'UPDATE' as const, itemId: order.items[0]!.id, quantity: input.quantity }] }),
    }, sales);
    const preview = await previewOrderChangeRequestPricing(request.id, admin);
    await reviewOrderChangeRequest({ requestId: request.id, decision: 'APPROVE', reviewRemark: null, expectedPriceRevision: preview.priceRevision,
      expectedQuoteToken: preview.quoteToken ?? undefined, expectedProductionFactsToken: preview.productionFactsToken, pendingChargeResolutions: [] }, admin);
  }
  async function deliver(orderId: string) {
    const send = vi.fn().mockResolvedValue({ ok: true, errorMessage: null, retryCount: 0 });
    const [job] = await completionJobs(orderId);
    const { payload } = job!.payload as unknown as { payload: NotificationPayloadFor<'ORDER_COMPLETED'> };
    const outcome = await notify('ORDER_COMPLETED', payload, { webhookSender: send, mockMode: false });
    return { sent: send.mock.calls.length, skipped: outcome.skipped };
  }

  it('连续两次只改交期后，原来的完工通知仍可发出一次', async () => {
    const orderId = await completedOrder();
    const { completedAt } = await db.order.findUniqueOrThrow({ where: { id: orderId } });
    await change(orderId, { promisedDate: '2027-03-01' });
    await change(orderId, { promisedDate: '2027-03-02' });

    expect(await db.order.findUniqueOrThrow({ where: { id: orderId } })).toMatchObject({ status: 'PACKING', workOrderVersion: 3, completedAt });
    expect(await jobStates(orderId)).toEqual([['v1', 'PENDING', null]]);
    expect(await deliver(orderId)).toEqual({ sent: 1, skipped: 0 });
  });

  it('改交期后再取消工单，排队的完工通知不再发出', async () => {
    const orderId = await completedOrder();
    await change(orderId, { promisedDate: '2027-03-01' });
    const order = await db.order.findUniqueOrThrow({ where: { id: orderId } });
    const request = await createOrderChangeRequest({ orderId, expectedRevision: order.revision, expectedWorkOrderVersion: order.workOrderVersion, type: 'CANCEL', reason: '客户不再需要', items: [] }, sales);
    const preview = await previewOrderCancellationSettlement({ requestId: request.id, producedQty: 1000 }, admin);
    await reviewOrderChangeRequest({ requestId: request.id, decision: 'APPROVE', reviewRemark: null, producedQty: 1000, pendingChargeResolutions: [],
      expectedPriceRevision: preview.priceRevision, expectedQuoteToken: preview.quoteToken, expectedProductionFactsToken: preview.productionFactsToken }, admin);

    expect(await jobStates(orderId)).toEqual([['v1', 'CANCELLED', 'OrderCancelledBeforeCompletionNotification']]);
    expect(await deliver(orderId)).toEqual({ sent: 0, skipped: 1 });
  });

  it('改交期后增加数量，旧完工通知取消，补做完成后只发新通知', async () => {
    const orderId = await completedOrder();
    await change(orderId, { promisedDate: '2027-03-01' });
    await change(orderId, { quantity: 1500 });

    expect(await db.order.findUniqueOrThrow({ where: { id: orderId } })).toMatchObject({ workOrderVersion: 3, completedAt: null });
    expect(await jobStates(orderId)).toEqual([['v1', 'CANCELLED', 'SupersededWorkOrderVersion']]);
    for (const job of await db.productionJob.findMany({ where: { orderId, workOrderVersion: 3, status: { notIn: ['COMPLETED', 'CARRIED', 'CANCELLED'] } } })) {
      await registerProductionCompletion({ jobId: job.id, revision: job.revision, quantity: '500', mode: 'COMPLETE', reason: '' }, worker);
    }
    expect(await jobStates(orderId)).toEqual([['v1', 'CANCELLED', 'SupersededWorkOrderVersion'], ['v3', 'PENDING', null]]);
    expect(await deliver(orderId)).toEqual({ sent: 0, skipped: 1 });
  });
});

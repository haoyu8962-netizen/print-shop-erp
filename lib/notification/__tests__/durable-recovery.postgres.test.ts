import { randomUUID } from 'node:crypto';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { BackgroundJobQueue, BackgroundJobStatus, NotificationStatus, Role } from '@/generated/prisma/enums';
import type { AuditActor } from '@/lib/audit-log';
import { reconcileExpiredBackgroundJobLeases } from '@/lib/background-jobs/lease-reaper';
import { enqueueNotificationJob, handleNotificationJob } from '@/lib/background-jobs/notification';
import { cancelPendingBackgroundJob, failBackgroundJob, retryDeadBackgroundJob } from '@/lib/background-jobs/repository';
import { db } from '@/lib/db';
import { countUnresolvedNotifications, listUnresolvedNotificationLogs } from '../admin';
import { dispatchNotification } from '../dispatch';
import { NOTIFICATION_JOB_CANCELLED_ERROR } from '../events';
import { runProductionAlertNotificationTask } from '../production-alerts';
import { createExternalDraft, createFixtureUser, disposableDatabase, submitWithLatestQuote } from '@/lib/order/__tests__/fixtures/external-order';
import { closeUndeliveredNotification, resolveUnknownNotification } from '../resolve';
import type { WebhookResult } from '../webhook';
import { claimJob, createGroup, createNotificationJob, deliveryLog, deliveryLogs, replaceRule, runJobOnce } from './fixtures/durable-delivery';

const { transport } = vi.hoisted(() => ({ transport: { prepare: vi.fn(), send: vi.fn() } }));

vi.mock('server-only', () => ({}));
vi.mock('../webhook', async (importActual) => ({
  ...(await importActual<typeof import('../webhook')>()),
  prepareWebhookSend: transport.prepare,
  sendWebhook: transport.send,
}));

const postgres = disposableDatabase ? describe : describe.skip;
const prefix = `recovery_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
const overdue = { outsourceId: 'outsource-recovery', supplierName: '顺达烫金厂', orderNo: 'GD-RECOVERY', daysOverdue: 2, expectedDate: '2026/12/01' };
const ok: WebhookResult = { ok: true, retries: 0 };
const unknown: WebhookResult = { ok: false, retries: 0, unknown: true, errorMessage: 'response lost after send' };
const limited: WebhookResult = { ok: false, retries: 0, retryable: true, errorMessage: 'http 429' };

let owner: AuditActor;
let restoreRule: (() => Promise<void>) | null = null;
let round = 0;

/** 已发出的「群地址 → 内容」，按发送先后排列。 */
const sent = () => transport.send.mock.calls.map(([url, content]) => ({ url, content }));

async function twoGroups(template = '外协超期 {supplierName}') {
  round += 1;
  const first = await createGroup(prefix, `first_${round}`);
  const second = await createGroup(prefix, `second_${round}`);
  restoreRule = await replaceRule('OUTSOURCE_OVERDUE', [first.id, second.id], template);
  const job = await createNotificationJob('OUTSOURCE_OVERDUE', overdue);
  return { first, second, job };
}

async function resolve(deliveryKey: string, channelId: string, resolution: Parameters<typeof resolveUnknownNotification>[1]) {
  const log = await deliveryLog(deliveryKey, channelId);
  return resolveUnknownNotification(log.id, resolution, owner, log.deliveryStateVersion, resolution === 'IGNORED' ? '已电话确认' : null);
}

postgres('通知投递中断后的恢复', () => {
  beforeAll(async () => {
    const actor = await createFixtureUser(`${prefix}_owner`, Role.ADMIN, '通知管理员');
    owner = { ...actor, username: actor.id, displayName: '通知管理员' };
  });

  beforeEach(() => {
    vi.stubEnv('NOTIFICATION_MOCK_MODE', 'false');
    transport.prepare.mockReset().mockResolvedValue({});
    transport.send.mockReset().mockResolvedValue(ok);
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await restoreRule?.();
    restoreRule = null;
  });

  describe('多群通知中途出错', () => {
    it.each(['DELIVERED', 'IGNORED'] as const)('前一群回执未知、后一群尚未发送时，核对为 %s 后继续发送后一群', async (resolution) => {
      const { first, second, job } = await twoGroups();
      transport.send.mockResolvedValueOnce(unknown);
      transport.prepare.mockResolvedValueOnce({}).mockRejectedValueOnce(new Error('database unavailable'));

      const interrupted = await runJobOnce(job.id);
      expect(interrupted).toMatchObject({ status: BackgroundJobStatus.DEAD, lastErrorCode: 'NotificationDeliveryUnknownError' });
      expect(await deliveryLogs(job.dedupeKey)).toHaveLength(2);
      expect(await deliveryLog(job.dedupeKey, second.id)).toMatchObject({
        status: NotificationStatus.RETRYING, errorMessage: 'delivery not started', messageContent: '外协超期 顺达烫金厂' });

      // 核对期间改了模板和收件群，未发送的群仍按原目标、原内容补发。
      await db.notificationRule.update({ where: { eventType: 'OUTSOURCE_OVERDUE' }, data: { messageTemplate: '新模板', channelIds: [first.id] } });
      expect(await resolve(job.dedupeKey, first.id, resolution)).toMatchObject({ rearmed: true, completed: false });
      expect(await runJobOnce(job.id)).toMatchObject({ status: BackgroundJobStatus.SUCCEEDED });

      expect(sent()).toEqual([
        { url: first.webhookUrl, content: '外协超期 顺达烫金厂' },
        { url: second.webhookUrl, content: '外协超期 顺达烫金厂' },
      ]);
      expect(await deliveryLog(job.dedupeKey, second.id)).toMatchObject({ status: NotificationStatus.SUCCESS, errorMessage: null });
    });

    it('后一群自动重试时送达，前一群不重复发送', async () => {
      const { first, second, job } = await twoGroups();
      transport.prepare.mockResolvedValueOnce({}).mockRejectedValueOnce(new Error('database unavailable'));

      expect(await runJobOnce(job.id)).toMatchObject({ status: BackgroundJobStatus.PENDING });
      expect(await runJobOnce(job.id)).toMatchObject({ status: BackgroundJobStatus.SUCCEEDED });

      expect(sent().map(({ url }) => url)).toEqual([first.webhookUrl, second.webhookUrl]);
      expect((await deliveryLogs(job.dedupeKey)).map(({ status }) => status)).toEqual([NotificationStatus.SUCCESS, NotificationStatus.SUCCESS]);
    });

    it.each([
      ['规则停用', (groups: { first: { id: string } }) => ({ isActive: false, channelIds: [groups.first.id] })],
      ['收件群移出规则', (groups: { first: { id: string } }) => ({ channelIds: [groups.first.id] })],
    ])('重试前%s，未送达的群不再发送并结束为失败', async (_name, change) => {
      const { first, second, job } = await twoGroups();
      transport.send.mockResolvedValueOnce(ok).mockResolvedValueOnce(limited);
      expect(await runJobOnce(job.id)).toMatchObject({ status: BackgroundJobStatus.PENDING });

      await db.notificationRule.update({ where: { eventType: 'OUTSOURCE_OVERDUE' }, data: change({ first }) });
      expect(await runJobOnce(job.id)).toMatchObject({ status: BackgroundJobStatus.SUCCEEDED });

      expect(sent()).toHaveLength(2);
      expect(await deliveryLog(job.dedupeKey, first.id)).toMatchObject({ status: NotificationStatus.SUCCESS });
      expect(await deliveryLog(job.dedupeKey, second.id)).toMatchObject({
        status: NotificationStatus.FAILED, errorMessage: 'notification target removed before send' });
    });
  });

  describe('回执未知写入后执行中断', () => {
    /** 第一群回执未知已写入，任务状态没来得及写回。 */
    async function interruptedAfterUnknown(maxAttempts: number) {
      const groups = await twoGroups();
      const { first, job } = groups;
      await db.backgroundJob.update({ where: { id: job.id }, data: { maxAttempts } });
      transport.send.mockResolvedValueOnce(unknown);
      const claimed = await claimJob(job.id);
      await expect(handleNotificationJob(claimed)).rejects.toMatchObject({ name: 'NotificationDeliveryUnknownError' });
      expect(await deliveryLog(job.dedupeKey, first.id)).toMatchObject({ status: NotificationStatus.UNKNOWN });
      return { ...groups, claimed };
    }

    const expectAwaitingOwner = async (jobId: string) =>
      expect(await db.backgroundJob.findUniqueOrThrow({ where: { id: jobId } })).toMatchObject({
        status: BackgroundJobStatus.DEAD, lastErrorCode: 'NotificationDeliveryUnknownError', result: { unknown: 1 } });

    it.each([
      ['DELIVERED', BackgroundJobStatus.SUCCEEDED, NotificationStatus.SUCCESS],
      ['NOT_DELIVERED_RETRY', BackgroundJobStatus.PENDING, NotificationStatus.RETRYING],
      ['IGNORED', BackgroundJobStatus.SUCCEEDED, NotificationStatus.FAILED],
    ] as const)('最后一次执行租期过期后，可以人工处置为 %s', async (resolution, jobStatus, logStatus) => {
      const { first, job } = await interruptedAfterUnknown(1);
      await db.backgroundJob.update({ where: { id: job.id }, data: { lockedAt: new Date('2000-01-01'), heartbeatAt: new Date('2000-01-01') } });
      await reconcileExpiredBackgroundJobLeases({ queue: BackgroundJobQueue.LIGHT, leaseMs: 300_000 });

      await expectAwaitingOwner(job.id);
      await resolve(job.dedupeKey, first.id, resolution);
      expect(await db.backgroundJob.findUniqueOrThrow({ where: { id: job.id } })).toMatchObject({ status: jobStatus });
      expect(await deliveryLog(job.dedupeKey, first.id)).toMatchObject({ status: logStatus });
    });

    it('停用规则后重新领取，任务仍停在待人工核对', async () => {
      const { first, job } = await interruptedAfterUnknown(4);
      await db.notificationRule.update({ where: { eventType: 'OUTSOURCE_OVERDUE' }, data: { isActive: false } });

      await runJobOnce(job.id);

      await expectAwaitingOwner(job.id);
      expect(await resolve(job.dedupeKey, first.id, 'DELIVERED')).toMatchObject({ completed: true });
    });

    it('重新领取后其他群照常投递，未知的群只计一次', async () => {
      const { first, second, job } = await interruptedAfterUnknown(4);

      await runJobOnce(job.id);

      await expectAwaitingOwner(job.id);
      expect(sent().map(({ url }) => url)).toEqual([first.webhookUrl, second.webhookUrl]);
    });

    it('执行以其他错误结束时，同样转为待人工核对', async () => {
      const { job, claimed } = await interruptedAfterUnknown(4);

      await failBackgroundJob(claimed, new Error('database unavailable'));

      await expectAwaitingOwner(job.id);
    });

    it.each([
      [BackgroundJobStatus.SUCCEEDED, null],
      [BackgroundJobStatus.DEAD, 'WorkerLeaseExpired'],
    ])('升级前已按 %s 结束的任务，遗留的未知记录仍可核对', async (status, lastErrorCode) => {
      const { first, job } = await interruptedAfterUnknown(4);
      await db.backgroundJob.update({ where: { id: job.id }, data: { status, lastErrorCode, finishedAt: new Date(), lockedBy: null, lockedAt: null, heartbeatAt: null } });

      expect(await resolve(job.dedupeKey, first.id, 'NOT_DELIVERED_RETRY')).toMatchObject({ rearmed: true });
      expect(await runJobOnce(job.id)).toMatchObject({ status: BackgroundJobStatus.SUCCEEDED });
      expect(await deliveryLog(job.dedupeKey, first.id)).toMatchObject({ status: NotificationStatus.SUCCESS });
    });
  });

  describe('重发前完工信息已失效', () => {
    async function completedOrderWithUnknown(replies: WebhookResult[]) {
      round += 1;
      const first = await createGroup(prefix, `first_${round}`);
      const second = await createGroup(prefix, `second_${round}`);
      restoreRule = await replaceRule('ORDER_COMPLETED', [first.id, second.id], '{orderNo} 已完工');
      const sales = await createFixtureUser(`${prefix}_sales_${round}`, Role.SALES, '通知销售');
      const orderId = await createExternalDraft(sales, { quantity: 1000, unitsPerBag: 10 });
      await submitWithLatestQuote(orderId, sales);
      const order = await db.order.update({ where: { id: orderId }, data: { status: 'COMPLETED', completedAt: new Date() } });
      const job = await createNotificationJob('ORDER_COMPLETED', {
        orderId, orderNo: order.orderNo, workOrderVersion: order.workOrderVersion, externalSalesName: '通知销售' });
      for (const reply of replies) transport.send.mockResolvedValueOnce(reply);
      expect(await runJobOnce(job.id)).toMatchObject({ status: BackgroundJobStatus.DEAD, lastErrorCode: 'NotificationDeliveryUnknownError' });
      transport.send.mockClear();
      return { first, second, job, orderId };
    }

    const changes = [
      ['工单已取消', { status: 'CANCELLED' as const }],
      ['工单已改版', { workOrderVersion: { increment: 1 } }],
    ] as const;

    it.each(changes)('%s：不再发送，消息结束为失败', async (_name, data) => {
      const { first, job, orderId } = await completedOrderWithUnknown([unknown, ok]);
      await db.order.update({ where: { id: orderId }, data });

      expect(await resolve(job.dedupeKey, first.id, 'NOT_DELIVERED_RETRY')).toMatchObject({ rearmed: true });
      expect(await runJobOnce(job.id)).toMatchObject({ status: BackgroundJobStatus.SUCCEEDED });

      expect(sent()).toEqual([]);
      expect(await deliveryLog(job.dedupeKey, first.id)).toMatchObject({
        status: NotificationStatus.FAILED, errorMessage: 'notification superseded before webhook send' });
    });

    it.each(changes)('等待发送期间%s：不再发送，消息结束为失败', async (_name, data) => {
      const { first, second, job, orderId } = await completedOrderWithUnknown([unknown, unknown]);
      await resolve(job.dedupeKey, first.id, 'NOT_DELIVERED_RETRY');
      await resolve(job.dedupeKey, second.id, 'NOT_DELIVERED_RETRY');
      transport.prepare.mockResolvedValueOnce({}).mockImplementationOnce(async () => {
        await db.order.update({ where: { id: orderId }, data });
        return {};
      });

      expect(await runJobOnce(job.id)).toMatchObject({ status: BackgroundJobStatus.SUCCEEDED });

      expect(sent().map(({ url }) => url)).toEqual([first.webhookUrl]);
      expect(await deliveryLog(job.dedupeKey, first.id)).toMatchObject({ status: NotificationStatus.SUCCESS });
      expect(await deliveryLog(job.dedupeKey, second.id)).toMatchObject({
        status: NotificationStatus.FAILED, errorMessage: 'notification superseded before webhook send' });
    });
  });

  describe('逾期通知排队期间工单有变化', () => {
    async function queuedOverdueOrder() {
      round += 1;
      const group = await createGroup(prefix, `overdue_${round}`);
      restoreRule = await replaceRule(
        'ORDER_OVERDUE', [group.id], '{orderNo} 交期 {promisedDate} 状态 {status}');
      const sales = await createFixtureUser(`${prefix}_overdue_${round}`, Role.SALES, '逾期销售');
      const orderId = await createExternalDraft(sales, { quantity: 1000, unitsPerBag: 10 });
      await submitWithLatestQuote(orderId, sales);
      const order = await db.order.update({
        where: { id: orderId },
        data: { status: 'CONFIRMED', promisedDate: new Date('2026-10-01T00:00:00Z') },
      });
      const job = await createNotificationJob('ORDER_OVERDUE', {
        orderId, orderNo: order.orderNo, externalSalesName: '逾期销售', customerRef: '未填',
        promisedDate: '2026/10/01', daysOverdue: 1, status: '已确认' });
      return { group, job, orderId, orderNo: order.orderNo };
    }

    it('已发货：不再发送逾期催单，也不留发送记录', async () => {
      const { job, orderId } = await queuedOverdueOrder();
      await db.order.update({ where: { id: orderId }, data: { status: 'SHIPPED' } });

      expect(await runJobOnce(job.id)).toMatchObject({ status: BackgroundJobStatus.SUCCEEDED });

      expect(sent()).toEqual([]);
      expect(await deliveryLogs(job.dedupeKey)).toEqual([]);
    });

    it('回执未知后已发货：人工确认未送达也不再重发，消息结束为失败', async () => {
      const { group, job, orderId } = await queuedOverdueOrder();
      transport.send.mockResolvedValueOnce(unknown);
      expect(await runJobOnce(job.id)).toMatchObject({
        status: BackgroundJobStatus.DEAD, lastErrorCode: 'NotificationDeliveryUnknownError' });
      transport.send.mockClear();
      await db.order.update({ where: { id: orderId }, data: { status: 'SHIPPED' } });

      expect(await resolve(job.dedupeKey, group.id, 'NOT_DELIVERED_RETRY')).toMatchObject({ rearmed: true });
      expect(await runJobOnce(job.id)).toMatchObject({ status: BackgroundJobStatus.SUCCEEDED });

      expect(sent()).toEqual([]);
      expect(await deliveryLog(job.dedupeKey, group.id)).toMatchObject({
        status: NotificationStatus.FAILED, errorMessage: 'notification superseded before webhook send' });
    });

    it('仍然逾期：按当前状态与交期发送', async () => {
      const { group, job, orderId, orderNo } = await queuedOverdueOrder();
      await db.order.update({
        where: { id: orderId },
        data: { status: 'PACKING', promisedDate: new Date('2026-10-02T00:00:00Z') },
      });

      expect(await runJobOnce(job.id)).toMatchObject({ status: BackgroundJobStatus.SUCCEEDED });

      expect(sent()).toEqual([
        { url: group.webhookUrl, content: `${orderNo} 交期 2026/10/02 状态 待打包发货` },
      ]);
    });
  });

  describe('人工重发耗尽次数后再次触发同一通知', () => {
    it.each([
      ['持续限流', async () => { transport.send.mockResolvedValue(limited); }],
      ['原群停用', async (channelId: string) => { await db.notificationChannel.update({ where: { id: channelId }, data: { isActive: false } }); }],
    ])('%s：保留人工指定的群和内容，不发给新规则中的群', async (_name, block) => {
      const { first, second, job } = await twoGroups();
      await db.notificationRule.update({ where: { eventType: 'OUTSOURCE_OVERDUE' }, data: { channelIds: [first.id] } });
      transport.send.mockResolvedValueOnce(unknown);
      await runJobOnce(job.id);
      await resolve(job.dedupeKey, first.id, 'NOT_DELIVERED_RETRY');
      await block(first.id);
      let exhausted = await runJobOnce(job.id);
      while (exhausted.status === BackgroundJobStatus.PENDING) exhausted = await runJobOnce(job.id);
      expect(exhausted.status).toBe(BackgroundJobStatus.DEAD);

      await db.notificationRule.update({ where: { eventType: 'OUTSOURCE_OVERDUE' }, data: { channelIds: [second.id], messageTemplate: '新模板' } });
      const repeated = await enqueueNotificationJob('OUTSOURCE_OVERDUE', overdue, { dedupeKey: job.dedupeKey });

      expect(repeated).toEqual({ jobId: job.id, created: false, requeued: false });
      expect(await db.backgroundJob.findUniqueOrThrow({ where: { id: job.id } })).toEqual(exhausted);

      // 原群恢复后，由管理员重试仍只补发原群和原内容。
      transport.send.mockReset().mockResolvedValue(ok);
      await db.notificationChannel.update({ where: { id: first.id }, data: { isActive: true } });
      expect(await retryDeadBackgroundJob(job.id)).toBe(true);
      expect(await runJobOnce(job.id)).toMatchObject({ status: BackgroundJobStatus.SUCCEEDED });
      expect(sent()).toEqual([{ url: first.webhookUrl, content: '外协超期 顺达烫金厂' }]);
      expect(await deliveryLogs(job.dedupeKey)).toMatchObject([{ channelId: first.id, status: NotificationStatus.SUCCESS }]);
    });
  });

  describe('生产提醒定时复扫遇到已耗尽次数的同一提醒', () => {
    const releasedAt = new Date('2026-09-14T02:00:00Z');
    const scanAt = new Date('2026-09-20T02:00:00Z');

    function scanOnce(event: 'PRODUCTION_STAGNANT' | 'PRODUCTION_PROGRESS_ANOMALY', orderId: string, orderNo: string) {
      return runProductionAlertNotificationTask(
        '2026-09-20',
        {
          load: async () => ({
            progress: [{ id: `${orderId}_packing`, orderId, orderNo, operationType: 'PACKING', completedQty: '10', reportedAt: releasedAt }],
            stages: [{ orderId, foilFreeQty: '0', carriedFoilingQty: '0', carriedPackingQty: '0' }],
            releasedOrders: [{ orderId, orderNo, releaseKey: `${orderId}_release`, releasedAt }],
            claims: [],
            nextCursor: null,
          }),
        },
        undefined,
        {
          configuration: async () => ({
            anomalyEnabled: event === 'PRODUCTION_PROGRESS_ANOMALY',
            stagnationEnabled: event === 'PRODUCTION_STAGNANT',
            stagnationDays: 3,
            scanBatchSize: 10,
          }),
          now: () => scanAt,
          dispatch: dispatchNotification,
        },
      );
    }

    /** 生产提醒按老板角色的群路由发送，这里临时只开到本用例的群，结束后恢复原设置。 */
    async function routeOwnerTo(channelId: string) {
      const key = 'management_notification_routing';
      const before = await db.setting.findUnique({ where: { key } });
      const value = { factoryConfirmer: { enabled: false, channelIds: [] }, owner: { enabled: true, channelIds: [channelId] } };
      await db.setting.upsert({ where: { key }, create: { key, value }, update: { value } });
      return async () => {
        if (before) await db.setting.update({ where: { key }, data: { value: before.value ?? {} } });
        else await db.setting.delete({ where: { key } });
      };
    }

    it.each(['PRODUCTION_STAGNANT', 'PRODUCTION_PROGRESS_ANOMALY'] as const)('%s：保持停止并留在待处理列表，不再续加投递次数', async (event) => {
      vi.stubEnv('BACKGROUND_JOBS_MODE', 'durable');
      round += 1;
      const group = await createGroup(prefix, `scan_${round}`);
      const restoreRouting = await routeOwnerTo(group.id);
      restoreRule = await replaceRule(event, [group.id], '生产提醒 {orderNo}');
      const orderId = `${prefix}_order_${round}`;
      const orderNo = `SCAN-${round}`;
      try {
        await scanOnce(event, orderId, orderNo);
        const job = await db.backgroundJob.findFirstOrThrow({ where: { dedupeKey: { startsWith: `notification:${event}:${orderId}:` } } });
        transport.send.mockResolvedValue(limited);
        let exhausted = await runJobOnce(job.id);
        while (exhausted.status === BackgroundJobStatus.PENDING) exhausted = await runJobOnce(job.id);
        expect(exhausted).toMatchObject({ status: BackgroundJobStatus.DEAD, attempts: 4, maxAttempts: 4 });
        const stuck = await deliveryLog(job.dedupeKey, group.id);
        const listed = async () => (await listUnresolvedNotificationLogs({ limit: 200 })).some((row) => row.id === stuck.id);
        expect(await listed()).toBe(true);

        await scanOnce(event, orderId, orderNo);

        expect(await db.backgroundJob.findUniqueOrThrow({ where: { id: job.id } })).toEqual(exhausted);
        expect(await listed()).toBe(true);
        expect(sent()).toHaveLength(4);

        // 明确补发仍由管理员在原任务上重试。
        transport.send.mockReset().mockResolvedValue(ok);
        expect(await retryDeadBackgroundJob(job.id)).toBe(true);
        expect(await runJobOnce(job.id)).toMatchObject({ status: BackgroundJobStatus.SUCCEEDED });
        expect(await deliveryLog(job.dedupeKey, group.id)).toMatchObject({ status: NotificationStatus.SUCCESS });
      } finally {
        await restoreRouting();
      }
    });
  });

  describe('等待重试期间不再发送', () => {
    it('取消任务后，未送达的群结束为失败并写明任务已取消，已送达的群不变', async () => {
      const { first, second, job } = await twoGroups();
      transport.send.mockResolvedValueOnce(ok).mockResolvedValueOnce(limited);
      expect(await runJobOnce(job.id)).toMatchObject({ status: BackgroundJobStatus.PENDING });
      const waiting = await deliveryLog(job.dedupeKey, second.id);
      expect(waiting.status).toBe(NotificationStatus.RETRYING);

      expect(await cancelPendingBackgroundJob(job.id)).toBe(true);

      expect(await db.backgroundJob.findUniqueOrThrow({ where: { id: job.id } })).toMatchObject({ status: BackgroundJobStatus.CANCELLED });
      expect(await deliveryLog(job.dedupeKey, first.id)).toMatchObject({ status: NotificationStatus.SUCCESS });
      expect(await deliveryLog(job.dedupeKey, second.id)).toMatchObject({
        status: NotificationStatus.FAILED,
        errorMessage: NOTIFICATION_JOB_CANCELLED_ERROR,
        deliveryStateVersion: waiting.deliveryStateVersion + 1,
      });
      expect(sent()).toHaveLength(2);
    });

    it('取消任务不改动送达结果不明、仍待核对的群', async () => {
      const { first, second, job } = await twoGroups();
      transport.send.mockResolvedValueOnce(unknown).mockResolvedValueOnce(limited);
      await runJobOnce(job.id);
      await resolve(job.dedupeKey, first.id, 'NOT_DELIVERED_RETRY');
      await db.notificationLog.update({
        where: { deliveryKey_channelId: { deliveryKey: job.dedupeKey, channelId: second.id } },
        data: { status: NotificationStatus.UNKNOWN, errorMessage: 'response lost after send' },
      });

      expect(await cancelPendingBackgroundJob(job.id)).toBe(true);

      expect(await deliveryLog(job.dedupeKey, first.id)).toMatchObject({ status: NotificationStatus.FAILED, errorMessage: NOTIFICATION_JOB_CANCELLED_ERROR });
      expect(await deliveryLog(job.dedupeKey, second.id)).toMatchObject({ status: NotificationStatus.UNKNOWN });
    });

    it('规则停用后下一轮不发送，全部未送达的群结束为失败', async () => {
      const { first, second, job } = await twoGroups();
      transport.send.mockResolvedValue(limited);
      expect(await runJobOnce(job.id)).toMatchObject({ status: BackgroundJobStatus.PENDING });

      await db.notificationRule.update({ where: { eventType: 'OUTSOURCE_OVERDUE' }, data: { isActive: false } });
      expect(await runJobOnce(job.id)).toMatchObject({ status: BackgroundJobStatus.SUCCEEDED });

      expect(sent()).toHaveLength(2);
      for (const group of [first, second]) {
        expect(await deliveryLog(job.dedupeKey, group.id)).toMatchObject({
          status: NotificationStatus.FAILED, errorMessage: 'notification target removed before send' });
      }
    });
  });

  describe('已停用事件的自动重试已耗尽', () => {
    it('留在待处理列表中，填写理由后可以结束并移出列表', async () => {
      round += 1;
      const group = await createGroup(prefix, `retired_${round}`);
      const deliveryKey = `notification:CS_PERIOD_ENDING:${randomUUID()}`;
      await db.backgroundJob.create({
        data: {
          type: 'NOTIFICATION',
          queue: BackgroundJobQueue.LIGHT,
          dedupeKey: deliveryKey,
          payload: { event: 'CS_PERIOD_ENDING', payload: { periodId: 'retired-period' } },
          status: BackgroundJobStatus.DEAD,
          attempts: 4,
          maxAttempts: 4,
          lastErrorCode: 'UnknownNotificationEventError',
        },
      });
      const stuck = await db.notificationLog.create({
        data: {
          eventType: 'CS_PERIOD_ENDING',
          channelId: group.id,
          deliveryKey,
          destinationFingerprint: 'retired-fingerprint',
          messageContent: '客服周期即将结束',
          status: NotificationStatus.RETRYING,
          errorMessage: 'http 429',
          lastAttemptAt: new Date(),
        },
      });
      const listed = async () => (await listUnresolvedNotificationLogs({ limit: 200 })).some((row) => row.id === stuck.id);

      expect(await listed()).toBe(true);
      const before = await countUnresolvedNotifications();
      await closeUndeliveredNotification(stuck.id, owner, stuck.deliveryStateVersion, '客服周期已删除');

      expect(await listed()).toBe(false);
      expect(await countUnresolvedNotifications()).toBe(before - 1);
      expect(await deliveryLog(deliveryKey, group.id)).toMatchObject({ status: NotificationStatus.FAILED, errorMessage: '人工关闭：客服周期已删除' });
    });
  });

  describe('历史消息缺少原目标信息', () => {
    const forgetDestination = (deliveryKey: string, channelId: string) => db.notificationLog.update({
      where: { deliveryKey_channelId: { deliveryKey, channelId } }, data: { destinationFingerprint: null } });

    it.each(['DELIVERED', 'IGNORED'] as const)('拒绝重发且保持待核对，之后仍可处置为 %s', async (resolution) => {
      const { first, job } = await twoGroups();
      transport.send.mockResolvedValueOnce(unknown);
      await runJobOnce(job.id);
      const before = await forgetDestination(job.dedupeKey, first.id);

      await expect(resolve(job.dedupeKey, first.id, 'NOT_DELIVERED_RETRY')).rejects.toMatchObject({ code: 'DESTINATION_UNVERIFIABLE' });
      expect(await deliveryLog(job.dedupeKey, first.id)).toEqual(before);
      expect(await resolve(job.dedupeKey, first.id, resolution)).toMatchObject({ completed: true });
    });

    it('此前已确认重发的同组消息不再重发，其余群照常补发', async () => {
      const { first, second, job } = await twoGroups();
      transport.send.mockResolvedValueOnce(unknown).mockResolvedValueOnce(unknown);
      await runJobOnce(job.id);
      await resolve(job.dedupeKey, first.id, 'NOT_DELIVERED_RETRY');
      await forgetDestination(job.dedupeKey, first.id);

      expect(await resolve(job.dedupeKey, second.id, 'NOT_DELIVERED_RETRY')).toMatchObject({ rearmed: true, unverifiableClosedCount: 1 });
      expect(await runJobOnce(job.id)).toMatchObject({ status: BackgroundJobStatus.SUCCEEDED });

      expect(sent().map(({ url }) => url)).toEqual([first.webhookUrl, second.webhookUrl, second.webhookUrl]);
      expect(await deliveryLog(job.dedupeKey, first.id)).toMatchObject({
        status: NotificationStatus.FAILED, errorMessage: '人工核对：未送达；缺少原群信息，不再重发' });
    });

    it('已停在重试中的消息可以填写理由结束，并留下操作记录', async () => {
      const { first, job } = await twoGroups();
      transport.send.mockResolvedValueOnce(unknown);
      await runJobOnce(job.id);
      await resolve(job.dedupeKey, first.id, 'NOT_DELIVERED_RETRY');
      const queued = await deliveryLog(job.dedupeKey, first.id);
      await expect(closeUndeliveredNotification(queued.id, owner, queued.deliveryStateVersion, '已电话通知')).rejects.toMatchObject({ code: 'JOB_NOT_READY' });
      await forgetDestination(job.dedupeKey, first.id);
      expect(await runJobOnce(job.id)).toMatchObject({ status: BackgroundJobStatus.DEAD, lastErrorCode: 'NotificationReplayTerminalError' });

      const stuck = await deliveryLog(job.dedupeKey, first.id);
      expect(stuck.status).toBe(NotificationStatus.RETRYING);
      await expect(closeUndeliveredNotification(stuck.id, owner, stuck.deliveryStateVersion, '  ')).rejects.toMatchObject({ code: 'INVALID_REASON' });
      await expect(closeUndeliveredNotification(stuck.id, owner, stuck.deliveryStateVersion + 1, '已电话通知')).rejects.toMatchObject({ code: 'CONFLICT' });
      await closeUndeliveredNotification(stuck.id, owner, stuck.deliveryStateVersion, ' 已电话通知 ');

      expect(await deliveryLog(job.dedupeKey, first.id)).toMatchObject({ status: NotificationStatus.FAILED, errorMessage: '人工关闭：已电话通知' });
      expect(await db.businessAuditLog.findFirstOrThrow({ where: { entityId: stuck.id, action: 'CLOSE_UNDELIVERED_NOTIFICATION' } })).toMatchObject({
        actorId: owner.id, before: { status: 'RETRYING' }, after: { status: 'FAILED' } });
      expect(sent()).toHaveLength(2);
    });
  });
});

import { randomUUID } from 'node:crypto';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { BackgroundJobQueue, BackgroundJobStatus, NotificationStatus, Role } from '@/generated/prisma/enums';
import type { AuditActor } from '@/lib/audit-log';
import { reconcileExpiredBackgroundJobLeases } from '@/lib/background-jobs/lease-reaper';
import { handleNotificationJob } from '@/lib/background-jobs/notification';
import { failBackgroundJob } from '@/lib/background-jobs/repository';
import { db } from '@/lib/db';
import { createFixtureUser, disposableDatabase } from '@/lib/order/__tests__/fixtures/external-order';
import { resolveUnknownNotification, type UnknownNotificationResolution } from '../resolve';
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
const stock = { materialName: '珠光纸', currentStock: '1.50', safetyStock: '5.00' };
const ok: WebhookResult = { ok: true, retries: 0 };
const unknown: WebhookResult = { ok: false, retries: 0, unknown: true, errorMessage: 'response lost after send' };
const limited: WebhookResult = { ok: false, retries: 0, retryable: true, errorMessage: 'http 429' };

let owner: AuditActor;
let restoreRule: (() => Promise<void>) | null = null;
let round = 0;

/** 已发出的「群地址 → 内容」，按发送先后排列。 */
const sent = () => transport.send.mock.calls.map(([url, content]) => ({ url, content }));

async function twoGroups(template = '库存预警 {materialName}') {
  round += 1;
  const first = await createGroup(prefix, `first_${round}`);
  const second = await createGroup(prefix, `second_${round}`);
  restoreRule = await replaceRule('STOCK_ALERT', [first.id, second.id], template);
  const job = await createNotificationJob('STOCK_ALERT', stock);
  return { first, second, job };
}

async function resolve(deliveryKey: string, channelId: string, resolution: UnknownNotificationResolution) {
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
        status: NotificationStatus.RETRYING, errorMessage: 'delivery not started', messageContent: '库存预警 珠光纸' });

      // 核对期间改了模板和收件群，未发送的群仍按原目标、原内容补发。
      await db.notificationRule.update({ where: { eventType: 'STOCK_ALERT' }, data: { messageTemplate: '新模板', channelIds: [first.id] } });
      expect(await resolve(job.dedupeKey, first.id, resolution)).toMatchObject({ rearmed: true, completed: false });
      expect(await runJobOnce(job.id)).toMatchObject({ status: BackgroundJobStatus.SUCCEEDED });

      expect(sent()).toEqual([
        { url: first.webhookUrl, content: '库存预警 珠光纸' },
        { url: second.webhookUrl, content: '库存预警 珠光纸' },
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

      await db.notificationRule.update({ where: { eventType: 'STOCK_ALERT' }, data: change({ first }) });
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
      await db.notificationRule.update({ where: { eventType: 'STOCK_ALERT' }, data: { isActive: false } });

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
});

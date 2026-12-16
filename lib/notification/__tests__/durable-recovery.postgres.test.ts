import { randomUUID } from 'node:crypto';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { BackgroundJobStatus, NotificationStatus, Role } from '@/generated/prisma/enums';
import type { AuditActor } from '@/lib/audit-log';
import { db } from '@/lib/db';
import { createFixtureUser, disposableDatabase } from '@/lib/order/__tests__/fixtures/external-order';
import { resolveUnknownNotification, type UnknownNotificationResolution } from '../resolve';
import type { WebhookResult } from '../webhook';
import { createGroup, createNotificationJob, deliveryLog, deliveryLogs, replaceRule, runJobOnce } from './fixtures/durable-delivery';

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
});

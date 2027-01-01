import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { db } from '@/lib/db';
import { isolatedDatabase } from '@/lib/production/__tests__/fixtures/assigned-production';
import { ChannelInUseError, deleteChannel, listChannelsWithRefCount, listLogs, listNotificationConfiguration } from '../admin';
import { NOTIFICATION_EVENTS } from '../events';
import { notify } from '../notify';

vi.mock('server-only', () => ({}));

const pg = isolatedDatabase ? describe : describe.skip;
const key = `retired-${randomUUID()}`;
const RETIRED_EVENT = 'STOCK_ALERT';

pg.sequential('已删除事件留下的通知规则 · 真实数据库', () => {
  let channelId: string;
  let logChannelId: string;
  const newChannel = async (name: string) => (await db.notificationChannel.create({
    data: { channelKey: `${key}-${name}`, channelName: name, transport: 'WECOM_SMART_BOT', isActive: false }, select: { id: true },
  })).id;
  const retiredRule = () => db.notificationRule.findUniqueOrThrow({ where: { eventType: RETIRED_EVENT } });

  beforeAll(async () => {
    channelId = await newChannel('管理群');
    logChannelId = await newChannel('历史群');
    await db.notificationRule.create({ data: { eventType: RETIRED_EVENT, messageTemplate: '库存告警', channelIds: [channelId], isActive: true } });
    await db.notificationLog.create({ data: { eventType: RETIRED_EVENT, channelId: logChannelId, messageContent: key, status: 'SUCCESS' } });
  });
  afterAll(async () => {
    vi.restoreAllMocks();
    await db.notificationLog.deleteMany({ where: { channelId: { in: [channelId, logChannelId] } } });
    await db.notificationRule.deleteMany({ where: { eventType: RETIRED_EVENT } });
    await db.notificationChannel.deleteMany({ where: { channelKey: { startsWith: key } } });
  });

  it('规则列表只含现有事件，通知群不再显示被失效规则引用，历史日志仍可查看', async () => {
    const { rules, channels } = await listNotificationConfiguration();
    expect(rules.map((rule) => rule.eventType).sort()).toEqual(Object.values(NOTIFICATION_EVENTS).sort());
    expect(channels.find((channel) => channel.id === channelId)?.referencingConfigurationCount).toBe(0);
    expect((await listChannelsWithRefCount()).find((channel) => channel.id === channelId)?.referencingConfigurationCount).toBe(0);
    expect((await listLogs({ limit: 20 })).some((log) => log.eventType === RETIRED_EVENT && log.channelId === logChannelId)).toBe(true);
  });

  it('现有事件的规则即使未启用也阻止删除；只有失效规则引用时可以删除，且不修改该规则', async () => {
    const eventType = NOTIFICATION_EVENTS.DAILY_WORKER_SALARY;
    const original = await db.notificationRule.findUniqueOrThrow({ where: { eventType } });
    await db.notificationRule.update({ where: { eventType }, data: { isActive: false, channelIds: [channelId] } });
    try {
      const error = await deleteChannel(channelId).catch((reason: unknown) => reason);
      expect(error).toBeInstanceOf(ChannelInUseError);
      expect((error as ChannelInUseError).references).toEqual([{ kind: 'rule', eventType }]);
    } finally {
      await db.notificationRule.update({ where: { eventType }, data: { isActive: original.isActive, channelIds: original.channelIds } });
    }

    const before = await retiredRule();
    await deleteChannel(channelId);
    expect(await db.notificationChannel.count({ where: { id: channelId } })).toBe(0);
    expect(await retiredRule()).toEqual(before);
  });

  it('失效规则残留的群编号不影响现有事件发送', async () => {
    const eventType = NOTIFICATION_EVENTS.DAILY_WORKER_SALARY;
    const original = await db.notificationRule.findUniqueOrThrow({ where: { eventType } });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await db.notificationRule.update({ where: { eventType }, data: { isActive: true, channelIds: [logChannelId] } });
    try {
      expect((await retiredRule()).channelIds).toEqual([channelId]);
      await notify(eventType, { date: '2026-12-30', workerCount: 1, totalAmount: '200.00' });
      expect(await db.notificationLog.count({ where: { eventType, channelId: logChannelId } })).toBe(1);
      expect(warn.mock.calls.flat().join(' ')).not.toContain('stale');
    } finally {
      await db.notificationRule.update({ where: { eventType }, data: { isActive: original.isActive, channelIds: original.channelIds } });
      await db.notificationLog.deleteMany({ where: { channelId: logChannelId, eventType } });
    }
  });
});

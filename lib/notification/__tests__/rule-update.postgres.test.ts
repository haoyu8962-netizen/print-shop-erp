import { randomUUID } from 'node:crypto';
import { Client } from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '@/lib/db';
import { disposableDatabase } from '@/lib/order/__tests__/fixtures/external-order';
import { getRule, RuleChangedError, updateRule } from '../admin';
import { smartBotIdDigest } from '../smart-bot';
import { createGroup, replaceRule } from './fixtures/durable-delivery';

vi.mock('server-only', () => ({}));

const postgres = disposableDatabase ? describe : describe.skip;
const prefix = `rule_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
const EVENT = 'OUTSOURCE_OVERDUE';
const TEMPLATE = '外协逾期 {outsourceNo}';

let legacyId: string;
let boundId: string;
let restoreRule: (() => Promise<void>) | null = null;

async function openRule() {
  const rule = await getRule(EVENT);
  if (!rule) throw new Error('缺少通知规则');
  return rule;
}

type Settled = { status: 'fulfilled' } | { status: 'rejected'; reason: unknown };

/** 占住群记录，让两次保存依次进入等待后再一起放行；以数据库的等待状态为准，不用固定延时。 */
async function saveWhileGroupLocked(channelId: string, saves: ReadonlyArray<() => Promise<void>>): Promise<Settled[]> {
  const gate = new Client({ connectionString: process.env.DATABASE_URL });
  await gate.connect();
  const pending: Promise<Settled>[] = [];
  try {
    await gate.query('BEGIN');
    await gate.query('SELECT id FROM "NotificationChannel" WHERE id = $1 FOR UPDATE', [channelId]);
    for (const [index, save] of saves.entries()) {
      pending.push(save().then(
        () => ({ status: 'fulfilled' as const }),
        (reason: unknown) => ({ status: 'rejected' as const, reason }),
      ));
      await vi.waitFor(async () => {
        const waiting = await db.$queryRaw<Array<{ count: number }>>`
          SELECT count(*)::int AS count FROM pg_stat_activity
           WHERE datname = current_database() AND query LIKE '%"Notification%'
             AND cardinality(pg_blocking_pids(pid)) > 0`;
        expect(waiting[0]!.count).toBeGreaterThanOrEqual(index + 1);
      }, { timeout: 4_000, interval: 25 });
    }
  } finally {
    await gate.query('ROLLBACK');
    await gate.end();
  }
  return Promise.all(pending);
}

postgres('通知规则的保存', () => {
  beforeAll(async () => {
    legacyId = (await createGroup(prefix, 'legacy')).id;
    boundId = (await db.notificationChannel.create({
      data: {
        channelKey: `${prefix}_bound`, channelName: `${prefix}_bound`, transport: 'WECOM_SMART_BOT', isActive: true,
        smartBotBotDigest: smartBotIdDigest('rule-test-bot'), smartBotTargetId: `${prefix}_group`,
        smartBotChatType: 'GROUP', smartBotBoundAt: new Date('2026-09-04T00:00:00.000Z'),
      },
    })).id;
  });

  beforeEach(() => {
    vi.stubEnv('WECOM_SMART_BOT_ID', 'rule-test-bot');
    vi.stubEnv('WECOM_SMART_BOT_SECRET', 'placeholder');
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await restoreRule?.();
    restoreRule = null;
  });

  afterAll(async () => {
    await db.notificationChannel.deleteMany({ where: { id: { in: [legacyId, boundId] } } });
  });

  it('一人停用、另一人同时改模板：后保存的人被拒绝，通知保持停用', async () => {
    restoreRule = await replaceRule(EVENT, [legacyId], TEMPLATE);
    const opened = await openRule();

    const [disabled, edited] = await saveWhileGroupLocked(legacyId, [
      () => updateRule(EVENT, { messageTemplate: TEMPLATE, channelIds: [legacyId], isActive: false }, opened.updatedAt),
      () => updateRule(EVENT, { messageTemplate: '新模板', channelIds: [legacyId], isActive: true }, opened.updatedAt),
    ]);

    expect(await openRule()).toMatchObject({ isActive: false, messageTemplate: TEMPLATE, channelIds: [legacyId] });
    expect(disabled).toEqual({ status: 'fulfilled' });
    expect(edited).toMatchObject({ status: 'rejected', reason: expect.any(RuleChangedError) });
  });

  it('停用后再从旧页面保存：收件群可用时同样拒绝，不会重新启用', async () => {
    restoreRule = await replaceRule(EVENT, [boundId], TEMPLATE);
    const opened = await openRule();
    await updateRule(EVENT, { messageTemplate: TEMPLATE, channelIds: [boundId], isActive: false }, opened.updatedAt);

    await expect(
      updateRule(EVENT, { messageTemplate: '新模板', channelIds: [boundId], isActive: true }, opened.updatedAt),
    ).rejects.toBeInstanceOf(RuleChangedError);
    expect(await openRule()).toMatchObject({ isActive: false, messageTemplate: TEMPLATE });
  });

  it('重新打开后可以继续修改；重复提交相同内容不报错，也不再改动记录', async () => {
    restoreRule = await replaceRule(EVENT, [boundId], TEMPLATE);
    const opened = await openRule();
    const change = { messageTemplate: '新模板', channelIds: [boundId], isActive: true };
    await updateRule(EVENT, change, opened.updatedAt);
    const saved = await openRule();
    expect(saved).toMatchObject(change);
    expect(saved.updatedAt.getTime()).toBeGreaterThan(opened.updatedAt.getTime());

    await updateRule(EVENT, change, opened.updatedAt);
    expect(await openRule()).toEqual(saved);

    await updateRule(EVENT, { ...change, isActive: false }, saved.updatedAt);
    expect(await openRule()).toMatchObject({ messageTemplate: '新模板', isActive: false });
  });
});

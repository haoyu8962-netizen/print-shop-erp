import { randomUUID } from 'node:crypto';
import { Client } from 'pg';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '@/lib/db';
import { disposableDatabase } from '@/lib/order/__tests__/fixtures/external-order';

const { sdkMock } = vi.hoisted(() => {
  type Handler = (...args: unknown[]) => void;
  class FakeWSClient {
    handlers = new Map<string, Handler[]>();
    sendMessage = vi.fn(async () => ({ errcode: 0 }));
    disconnect = vi.fn();
    connect = vi.fn(() => this);

    constructor(public readonly options: Record<string, unknown>) {
      sdk.instances.push(this);
    }

    on(event: string, handler: Handler): this {
      const handlers = this.handlers.get(event) ?? [];
      handlers.push(handler);
      this.handlers.set(event, handlers);
      return this;
    }

    emit(event: string, ...args: unknown[]): void {
      for (const handler of this.handlers.get(event) ?? []) handler(...args);
    }
  }
  class FakeWSAuthFailureError extends Error {}
  const sdk = { instances: [] as FakeWSClient[], FakeWSClient, FakeWSAuthFailureError };
  return { sdkMock: sdk };
});

vi.mock('server-only', () => ({}));
vi.mock('@wecom/aibot-node-sdk', () => ({
  WSClient: sdkMock.FakeWSClient,
  WSAuthFailureError: sdkMock.FakeWSAuthFailureError,
}));
vi.mock('@/lib/notification/smart-bot-throttle', () => ({
  waitForSmartBotSendSlot: vi.fn(async () => undefined),
}));

import {
  hashSmartBotBindingCode,
  smartBotIdDigest,
  startWecomSmartBotConnector,
  stopWecomSmartBotConnector,
} from '../smart-bot';

const postgres = disposableDatabase ? describe : describe.skip;
const prefix = `sbbind_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
const BOT_ID = 'bot-id-placeholder';
const credentials = {
  NODE_ENV: 'production',
  NOTIFICATION_MOCK_MODE: 'false',
  WECOM_SMART_BOT_ID: BOT_ID,
  WECOM_SMART_BOT_SECRET: 'rotated-secret-placeholder',
} as NodeJS.ProcessEnv;

function bindingCode(character: string) {
  return `ERP-BIND-${character.repeat(32)}`;
}

async function createPendingTarget(name: string, code: string) {
  return db.notificationChannel.create({
    data: {
      channelKey: `${prefix}_${name}`,
      channelName: `${prefix}_${name}`,
      transport: 'WECOM_SMART_BOT',
      webhookUrl: null,
      isActive: false,
      smartBotBindingCodeHash: hashSmartBotBindingCode(code),
      smartBotBindingExpiresAt: new Date(Date.now() + 60 * 60 * 1000),
    },
    select: { id: true },
  });
}

function groupMessage(msgId: string, chatId: string, code: string) {
  return {
    body: {
      msgid: msgId,
      aibotid: BOT_ID,
      chatid: chatId,
      chattype: 'group',
      msgtype: 'text',
      text: { content: `@ERP智能机器人 ${code}` },
    },
  };
}

function sentContents(): string[] {
  const client = sdkMock.instances[0];
  return (client?.sendMessage.mock.calls ?? []).map((call) => {
    const body = (call as unknown[])[1] as { markdown: { content: string } };
    return body.markdown.content;
  });
}

postgres('企业微信群绑定', () => {
  const msgIds: string[] = [];

  beforeEach(async () => {
    await stopWecomSmartBotConnector();
    sdkMock.instances.length = 0;
  });

  afterEach(async () => {
    await stopWecomSmartBotConnector();
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    await db.notificationSmartBotBindingReceipt.deleteMany({
      where: { botDigest: smartBotIdDigest(BOT_ID), msgId: { in: msgIds } },
    });
    await db.notificationChannel.deleteMany({ where: { channelKey: { startsWith: prefix } } });
  });

  it('两个通知目标同时用同一个群绑定时，后一个在群里收到已被占用的提示，绑定码作废', async () => {
    const chatId = `${prefix}_group`;
    const codeA = bindingCode('A');
    const codeB = bindingCode('B');
    const first = await createPendingTarget('first', codeA);
    const second = await createPendingTarget('second', codeB);
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});

    startWecomSmartBotConnector(credentials);
    const client = sdkMock.instances[0]!;
    client.emit('authenticated');

    // 先占住两个目标的记录，让两次绑定都读到群未占用后再一起写入。
    const gate = new Client({ connectionString: process.env.DATABASE_URL });
    await gate.connect();
    try {
      await gate.query('BEGIN');
      await gate.query('SELECT id FROM "NotificationChannel" WHERE id = ANY($1) FOR UPDATE', [
        [first.id, second.id],
      ]);
      const firstMsg = `${prefix}_m1`;
      const secondMsg = `${prefix}_m2`;
      msgIds.push(firstMsg, secondMsg);
      client.emit('message.text', groupMessage(firstMsg, chatId, codeA));
      client.emit('message.text', groupMessage(secondMsg, chatId, codeB));
      await vi.waitFor(async () => {
        const waiting = await db.$queryRaw<Array<{ count: number }>>`
          SELECT count(*)::int AS count FROM pg_stat_activity
           WHERE datname = current_database() AND query LIKE '%"NotificationChannel"%'
             AND cardinality(pg_blocking_pids(pid)) > 0`;
        expect(waiting[0]!.count).toBe(2);
      }, { timeout: 8_000, interval: 25 });
    } finally {
      await gate.query('ROLLBACK');
      await gate.end();
    }

    await vi.waitFor(() => {
      expect(sentContents()).toHaveLength(2);
    }, { timeout: 8_000, interval: 25 });
    const contents = sentContents();
    expect(contents.filter((content) => content.includes('绑定成功'))).toHaveLength(1);
    expect(contents.filter((content) => content.includes('已绑定到另一个 ERP 通知目标'))).toHaveLength(1);
    for (const call of client.sendMessage.mock.calls) {
      expect((call as unknown[])[0]).toBe(chatId);
    }
    expect(errors).not.toHaveBeenCalled();

    const rows = await db.notificationChannel.findMany({
      where: { id: { in: [first.id, second.id] } },
      select: { smartBotTargetId: true, smartBotBindingCodeHash: true, smartBotBindingExpiresAt: true, isActive: true },
    });
    expect(rows.filter((row) => row.smartBotTargetId === chatId)).toHaveLength(1);
    for (const row of rows) {
      expect(row.smartBotBindingCodeHash).toBeNull();
      expect(row.smartBotBindingExpiresAt).toBeNull();
      expect(row.isActive).toBe(false);
    }
  }, 20_000);

  it('群已绑定后再用另一个绑定码，回复已被占用并作废该绑定码，原绑定不变', async () => {
    const chatId = `${prefix}_seq_group`;
    const codeC = bindingCode('C');
    const codeD = bindingCode('D');
    const first = await createPendingTarget('seq_first', codeC);
    const second = await createPendingTarget('seq_second', codeD);

    startWecomSmartBotConnector(credentials);
    const client = sdkMock.instances[0]!;
    client.emit('authenticated');

    const firstMsg = `${prefix}_seq_m1`;
    const secondMsg = `${prefix}_seq_m2`;
    msgIds.push(firstMsg, secondMsg);
    client.emit('message.text', groupMessage(firstMsg, chatId, codeC));
    await vi.waitFor(() => expect(sentContents()).toHaveLength(1), { timeout: 8_000, interval: 25 });
    client.emit('message.text', groupMessage(secondMsg, chatId, codeD));
    await vi.waitFor(() => expect(sentContents()).toHaveLength(2), { timeout: 8_000, interval: 25 });

    expect(sentContents()[0]).toContain('绑定成功');
    expect(sentContents()[1]).toContain('已绑定到另一个 ERP 通知目标');
    const [bound, rejected] = await Promise.all([
      db.notificationChannel.findUniqueOrThrow({ where: { id: first.id } }),
      db.notificationChannel.findUniqueOrThrow({ where: { id: second.id } }),
    ]);
    expect(bound.smartBotTargetId).toBe(chatId);
    expect(rejected.smartBotTargetId).toBeNull();
    expect(rejected.smartBotBindingCodeHash).toBeNull();
  }, 20_000);
});

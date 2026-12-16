import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { PrismaPg } from '@prisma/adapter-pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('server-only', () => ({}));
// 使用与业务相同的连接池配置，只把容量缩到 2，便于控制哪个连接先空出。
vi.hoisted(() => {
  process.env.DATABASE_POOL_MAX = '2';
});

import { analyticsRead } from '../analytics/queries';
import { databasePoolConfig } from '../database-session';
import { db } from '../db';
import { createChannel } from '../notification/admin';

const url = process.env.DATABASE_URL;
const isolated = !!url && url === process.env.E2E_DATABASE_URL &&
  new URL(url).pathname.slice(1) === process.env.E2E_DATABASE_CONFIRM_DATABASE;
const postgresDescribe = isolated ? describe : describe.skip;
const prefix = `tx_timeout_${randomUUID()}`;
const admin = { id: `${prefix}_admin`, role: 'ADMIN' as const };

type Holder = { pid: number; release: () => Promise<void> };

/** 占用一个连接，直到调用 release 才提交事务并归还。 */
async function holdConnection(): Promise<Holder> {
  let finish!: () => void;
  const finished = new Promise<void>((resolve) => { finish = resolve; });
  let ready!: (pid: number) => void;
  const started = new Promise<number>((resolve) => { ready = resolve; });
  const transaction = db.$transaction(async (tx) => {
    const [row] = await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`;
    ready(row!.pid);
    await finished;
  }, { timeout: 60_000 });
  const pid = await Promise.race([started, transaction.then(() => { throw new Error('占用事务提前结束'); })]);
  return { pid, release: async () => { finish(); await transaction; } };
}

postgresDescribe.sequential('事务排队超时后的连接 · PostgreSQL', () => {
  const observer = new pg.Client({ connectionString: url });

  beforeAll(async () => { await observer.connect(); });
  afterAll(async () => {
    await observer.query('DELETE FROM "NotificationChannel" WHERE "channelKey" LIKE $1', [`${prefix}%`]);
    await observer.end();
    await db.$disconnect();
  });

  async function activity(pid: number): Promise<{ state: string; query: string } | undefined> {
    const { rows } = await observer.query<{ state: string; query: string }>(
      'SELECT state, query FROM pg_stat_activity WHERE pid = $1', [pid],
    );
    return rows[0];
  }

  /** 迟到的事务启动语句已经发到该连接，且连接不再执行语句。 */
  async function waitForLateTransaction(pid: number) {
    await expect.poll(async () => {
      const current = await activity(pid);
      return current !== undefined && current.state !== 'active' &&
        /^(BEGIN|SET TRANSACTION|ROLLBACK)/.test(current.query);
    }, { timeout: 10_000, interval: 20 }).toBe(true);
  }

  async function savedChannels(channelKey: string): Promise<number> {
    const { rows } = await observer.query<{ count: number }>(
      'SELECT count(*)::int AS count FROM "NotificationChannel" WHERE "channelKey" = $1', [channelKey],
    );
    return rows[0]!.count;
  }

  async function saveDisabledChannel(name: string): Promise<string> {
    const channelKey = `${prefix}_${name}`;
    const { id } = await createChannel({
      channelKey, channelName: '事务超时验证', transport: 'WECOM_SMART_BOT', isActive: false,
    });
    expect(id).toBeTruthy();
    return channelKey;
  }

  it('经营分析等待超时后，复用同一连接的保存结果对独立连接可见', async () => {
    const released = await holdConnection();
    const occupied = await holdConnection();
    try {
      const read = vi.fn();
      const startedAt = performance.now();
      await expect(analyticsRead(admin, read)).rejects.toMatchObject({ code: 'P2028' });
      expect(performance.now() - startedAt).toBeLessThan(9_000);
      expect(read).not.toHaveBeenCalled();

      await released.release();
      await waitForLateTransaction(released.pid);

      // 另一个连接仍被占用，保存只能复用刚归还的连接。
      const channelKey = await saveDisabledChannel('analytics');
      const [current] = await db.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`;
      expect(current!.pid).toBe(released.pid);
      expect(await savedChannels(channelKey)).toBe(1);
      await expect.poll(async () => (await activity(released.pid))?.state).toBe('idle');
    } finally {
      await released.release();
      await occupied.release();
    }
  }, 30_000);

  it('多个事务同时等待超时后，空出的连接全部回到空闲状态并能继续保存', async () => {
    const holders = [await holdConnection(), await holdConnection()];
    const write = vi.fn();
    try {
      const results = await Promise.allSettled(Array.from({ length: 6 }, () =>
        db.$transaction(write, { maxWait: 200, timeout: 30_000 })));
      for (const result of results) {
        expect(result).toMatchObject({ status: 'rejected', reason: { code: 'P2028' } });
      }
    } finally {
      await Promise.all(holders.map((holder) => holder.release()));
    }
    expect(write).not.toHaveBeenCalled();

    await Promise.all(holders.map((holder) => waitForLateTransaction(holder.pid)));
    const keys = await Promise.all(['a', 'b', 'c', 'd'].map(saveDisabledChannel));
    for (const key of keys) expect(await savedChannels(key)).toBe(1);
    for (const holder of holders) {
      await expect.poll(async () => (await activity(holder.pid))?.state).toBe('idle');
    }

    // 正常提交与主动回滚沿用同一连接池，结果符合各自的事务边界。
    const committed = `${prefix}_committed`;
    const aborted = `${prefix}_aborted`;
    const data = (channelKey: string) => ({
      channelKey, channelName: '事务超时验证', transport: 'WECOM_SMART_BOT' as const, isActive: false,
    });
    await db.$transaction((tx) => tx.notificationChannel.create({ data: data(committed) }));
    await expect(db.$transaction(async (tx) => {
      await tx.notificationChannel.create({ data: data(aborted) });
      throw new Error('主动回滚');
    })).rejects.toThrow('主动回滚');
    expect(await savedChannels(committed)).toBe(1);
    expect(await savedChannels(aborted)).toBe(0);
  }, 30_000);

  it('回滚语句无法执行时移出该连接，后续查询使用新连接', async () => {
    const pool = new pg.Pool(databasePoolConfig(url!, { max: 1 }));
    const onPoolError = vi.fn();
    pool.on('error', onPoolError);
    const adapter = await new PrismaPg(pool).connect();
    const pidQuery = { sql: 'SELECT pg_backend_pid()', args: [], argTypes: [] };
    try {
      const transaction = await adapter.startTransaction();
      const pid = Number((await transaction.queryRaw(pidQuery)).rows[0]![0]);
      await observer.query('SELECT pg_terminate_backend($1)', [pid]);
      await expect.poll(() => activity(pid)).toBeUndefined();

      await transaction.rollback();
      expect(pool.totalCount).toBe(0);
      const next = Number((await adapter.queryRaw(pidQuery)).rows[0]![0]);
      expect(next).not.toBe(pid);
    } finally {
      await adapter.dispose();
      await pool.end();
    }
  }, 30_000);
});

import { Client } from 'pg';
import { expect } from 'vitest';

export type Outcome = { status: 'fulfilled' } | { status: 'rejected'; reason: unknown };

/** 库名和确认名一致、且属于一次性 E2E 库时才返回连接串；其他情况返回 null，由套件跳过。 */
export function isolatedDatabaseUrl(): string | null {
  const url = process.env.DATABASE_URL;
  if (!url || url !== process.env.E2E_DATABASE_URL) return null;
  const name = new URL(url).pathname.slice(1);
  return name === process.env.E2E_DATABASE_CONFIRM_DATABASE && /(?:^|_)e2e_/.test(name) ? url : null;
}

/**
 * 仓库维护和库存并发两套用例都会让事务停在仓库全局锁或物料行上，同时运行会互相
 * 卡住、把对方的等待也算进来。两套各自在开始时取得这把会话锁，依次运行。
 */
const WAREHOUSE_STOCK_SUITE_LOCK = 'print-shop-erp:test:warehouse-stock-suites';
export const SUITE_LOCK_WAIT_MS = 120_000;

export async function holdSuiteLock(url: string): Promise<() => Promise<void>> {
  const client = new Client({ connectionString: url });
  await client.connect();
  await client.query('SELECT pg_advisory_lock(hashtext($1))', [WAREHOUSE_STOCK_SUITE_LOCK]);
  return () => client.end();
}

function settle(promise: Promise<unknown>) {
  const state: { outcome: Outcome | null } = { outcome: null };
  const done = promise.then(
    () => { state.outcome = { status: 'fulfilled' }; },
    (reason: unknown) => { state.outcome = { status: 'rejected', reason }; },
  );
  return { state, done };
}

/**
 * 用独立连接锁住一行，依次放入两个事务，确认先到的已停在锁上、
 * 后到的也在等待或已经结束，再一起放行。
 */
export async function interleave(
  url: string,
  gateSql: string,
  gateId: string,
  first: () => Promise<unknown>,
  second: () => Promise<unknown>,
): Promise<[Outcome, Outcome]> {
  const gate = new Client({ connectionString: url });
  const observer = new Client({ connectionString: url });
  await gate.connect();
  await observer.connect();
  const pending: Array<ReturnType<typeof settle>> = [];
  try {
    const { rows: [{ pid }] } = await gate.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
    const waiting = async () => {
      const result = await observer.query<{ count: number }>(
        `WITH RECURSIVE blocked AS (
           SELECT pid FROM pg_stat_activity WHERE $1::int = ANY(pg_blocking_pids(pid))
           UNION
           SELECT activity.pid FROM pg_stat_activity activity JOIN blocked ON blocked.pid = ANY(pg_blocking_pids(activity.pid))
         ) SELECT count(*)::int AS count FROM blocked`,
        [pid],
      );
      return result.rows[0]!.count;
    };
    await gate.query('BEGIN');
    await gate.query(gateSql, [gateId]);
    const a = settle(first());
    pending.push(a);
    await expect.poll(waiting, { timeout: 4_000 }).toBe(1);
    const b = settle(second());
    pending.push(b);
    await expect.poll(async () => b.state.outcome !== null || (await waiting()) === 2, { timeout: 4_000 }).toBe(true);
    await gate.query('COMMIT');
    await Promise.all([a.done, b.done]);
    return [a.state.outcome!, b.state.outcome!];
  } finally {
    await gate.query('ROLLBACK');
    await Promise.all(pending.map(({ done }) => done));
    await gate.end();
    await observer.end();
  }
}

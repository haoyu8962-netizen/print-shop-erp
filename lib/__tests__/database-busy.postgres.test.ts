import { createServer, type Server } from 'node:net';
import { PrismaPg } from '@prisma/adapter-pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { PrismaClient } from '@/generated/prisma/client';
import { isDatabaseBusyError } from '../database-errors';
import { databasePoolConfig } from '../database-session';

const url = process.env.DATABASE_URL;
const isolated = !!url && url === process.env.E2E_DATABASE_URL &&
  new URL(url).pathname.slice(1) === process.env.E2E_DATABASE_CONFIRM_DATABASE;

function client(connectionString: string, connectionTimeoutMillis: number) {
  return new PrismaClient({ adapter: new PrismaPg(databasePoolConfig(connectionString, { max: 1, connectionTimeoutMillis })) });
}

const rejection = (work: Promise<unknown>) => work.then(
  () => { throw new Error('预期连接等待超时'); },
  (error: unknown) => error,
);

(isolated ? describe : describe.skip)('连接池等待超时 · PostgreSQL', () => {
  let db: PrismaClient;
  let finish!: () => void;
  let holder: Promise<unknown>;

  beforeAll(async () => {
    db = client(url!, 300);
    const finished = new Promise<void>((resolve) => { finish = resolve; });
    let ready!: () => void;
    const started = new Promise<void>((resolve) => { ready = resolve; });
    holder = db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT 1`;
      ready();
      await finished;
    }, { timeout: 60_000 });
    await started;
  });
  afterAll(async () => { await db.$disconnect(); });

  it.each<[string, (write: () => Promise<void>) => Promise<unknown>]>([
    ['默认事务', (write) => db.$transaction(write, { maxWait: 15_000, timeout: 20_000 })],
    ['可串行化事务', (write) => db.$transaction(write, { maxWait: 15_000, timeout: 20_000, isolationLevel: 'Serializable' })],
    ['模型查询', () => db.user.findFirst({ select: { id: true } })],
    ['原始查询', () => db.$queryRaw`SELECT 1`],
    ['成组查询', () => db.$transaction([db.user.count(), db.order.count()])],
  ])('%s先等到连接池超时，按繁忙处理且没有开始执行', async (_name, run) => {
    const write = vi.fn(async () => {});
    const error = await rejection(run(write));
    expect(isDatabaseBusyError(error), String(error)).toBe(true);
    expect(write).not.toHaveBeenCalled();
  });

  it('连接空出后同一操作可以重试成功，数据库自身的错误仍按未知异常上报', async () => {
    finish();
    await holder;
    await expect(db.$transaction((tx) => tx.user.count())).resolves.toBeGreaterThan(0);
    expect(isDatabaseBusyError(await rejection(db.$queryRaw`SELECT missing_column FROM "User"`))).toBe(false);
    expect(isDatabaseBusyError(await rejection(db.$transaction(() => Promise.reject(new Error('timeout')))))).toBe(false);
  });
});

describe('新建连接超时', () => {
  let server: Server;
  let address: string;
  beforeAll(async () => {
    // 接受连接但从不响应，模拟数据库来不及处理新连接。
    server = createServer(() => {});
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    address = `postgresql://test@127.0.0.1:${(server.address() as { port: number }).port}/none_test`;
  });
  afterAll(() => { server.close(); });

  it('建立连接超时按繁忙处理，连接被拒绝仍按未知异常上报', async () => {
    const slow = client(address, 300);
    expect(isDatabaseBusyError(await rejection(slow.$transaction(async () => {})))).toBe(true);
    expect(isDatabaseBusyError(await rejection(slow.user.count()))).toBe(true);
    await slow.$disconnect();

    const refused = client('postgresql://test@127.0.0.1:1/none_test', 2_000);
    expect(isDatabaseBusyError(await rejection(refused.$transaction(async () => {})))).toBe(false);
    await refused.$disconnect();
  });
});

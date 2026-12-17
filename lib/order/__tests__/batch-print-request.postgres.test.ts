import { createHash, randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { db } from '@/lib/db';
import { writePdfArtifact } from '@/lib/pdf/artifacts';
import { isolatedDatabase } from '@/lib/production/__tests__/fixtures/assigned-production';
import { requestBatchPrint } from '../batch-print';

vi.mock('server-only', () => ({}));
// 只核对任务账本与串行规则：工单读取与内容标识用替身，任务表、锁和文件存储用真实实现。
vi.mock('@/lib/order/print-view', () => ({
  getOrderForPrint: async (id: string) => ({ id, status: 'RELEASED', workOrderVersion: 1 }),
}));
vi.mock('@/lib/pdf/order-snapshot', () => ({ orderPdfSnapshotKey: (order: { id: string }) => `key-${order.id}` }));

const pg = isolatedDatabase ? describe : describe.skip;
const created: { users: string[] } = { users: [] };

async function admin() {
  const user = await db.user.create({ data: { username: `bp-${randomUUID().slice(0, 8)}`, password: 'fixture-no-login', role: 'ADMIN', displayName: '批量打印测试' } });
  created.users.push(user.id);
  return user.id;
}
const request = (actorId: string, orderIds: string[]) =>
  requestBatchPrint(actorId, { requestId: randomUUID(), orderIds }, 'https://erp.example.test');
const jobsOf = (actorId: string) => db.backgroundJob.findMany({
  where: { type: 'ORDER_BATCH_PDF', payload: { path: ['actorId'], equals: actorId } }, orderBy: { createdAt: 'asc' },
});
async function finish(jobId: string, result: object) {
  await db.backgroundJob.update({ where: { id: jobId }, data: { status: 'SUCCEEDED', finishedAt: new Date(), result } });
}

afterAll(async () => {
  if (!isolatedDatabase) return;
  await db.backgroundJob.deleteMany({ where: { type: 'ORDER_BATCH_PDF', OR: created.users.map((id) => ({ payload: { path: ['actorId'], equals: id } })) } });
  await db.user.deleteMany({ where: { id: { in: created.users } } });
});

pg('批量打印入队：复用与串行', () => {
  it('首次生成失败、重试成功后，同一时间窗内再次申请复用重试成功的文件', async () => {
    const actor = await admin();
    const orders = [`o-${randomUUID()}`, `o-${randomUUID()}`];
    const first = await request(actor, orders);
    await finish(first, { completed: 0, issues: [{ position: 1, message: '工单生成失败，请检查打印内容后重试' }] });
    const retry = await request(actor, orders);
    expect(retry).not.toBe(first);
    const artifactName = `${retry}-1.pdf`;
    await writePdfArtifact(artifactName, Buffer.from('%PDF-1.7\n'));
    await finish(retry, { completed: 2, issues: [], artifactName });

    expect(await request(actor, orders)).toBe(retry);
    expect((await jobsOf(actor)).map((job) => job.id)).toEqual([first, retry]);
  });

  it('首次失败后同时发起的多次申请只排一个任务', async () => {
    const actor = await admin();
    const orders = [`o-${randomUUID()}`];
    const first = await request(actor, orders);
    await finish(first, { completed: 0, issues: [{ position: 1, message: '工单生成失败，请检查打印内容后重试' }] });

    const ids = await Promise.all(Array.from({ length: 6 }, () => request(actor, orders)));
    expect(new Set(ids).size).toBe(1);
    const pending = (await jobsOf(actor)).filter((job) => job.status === 'PENDING');
    expect(pending.map((job) => job.id)).toEqual([ids[0]]);
  });

  // 占住同内容的入队锁，让申请停在“已查过成功结果、尚未查在途任务”的位置，再改动任务状态。
  async function requestWhileLocked(actor: string, orders: string[], change: () => Promise<void>) {
    const payload = { actorId: actor, baseUrl: 'https://erp.example.test', orders: orders.map((id) => ({ id, key: `key-${id}` })) };
    const key = `batch-print-request:${createHash('sha256').update(JSON.stringify(payload)).digest('hex')}`;
    let pending: Promise<string> | undefined;
    await db.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${key}))`;
      pending = request(actor, orders);
      await vi.waitFor(async () => {
        const [row] = await tx.$queryRaw<Array<{ waiting: bigint }>>`
          SELECT count(*) AS waiting FROM pg_locks
          WHERE locktype = 'advisory' AND NOT granted AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
            AND objid = (hashtext(${key})::bigint & 4294967295)::oid`;
        expect(Number(row!.waiting)).toBe(1);
      }, { timeout: 15_000, interval: 50 });
      await change();
    }, { timeout: 20_000 });
    return pending!;
  }

  it('等待入队锁期间首个任务恰好生成完成时，复用它的文件而不重新生成', async () => {
    const actor = await admin();
    const orders = [`o-${randomUUID()}`];
    const first = await request(actor, orders);
    await db.backgroundJob.update({ where: { id: first }, data: { status: 'RUNNING' } });
    const artifactName = `${first}-1.pdf`;

    const second = await requestWhileLocked(actor, orders, async () => {
      await writePdfArtifact(artifactName, Buffer.from('%PDF-1.7\n'));
      await finish(first, { completed: 1, issues: [], artifactName });
    });

    expect(second).toBe(first);
    expect((await jobsOf(actor)).map((job) => job.id)).toEqual([first]);
  });

  it('上一时间窗开始的任务在等锁期间完成时同样复用', async () => {
    const actor = await admin();
    const orders = [`o-${randomUUID()}`];
    const first = await request(actor, orders);
    const { dedupeKey } = await db.backgroundJob.findUniqueOrThrow({ where: { id: first } });
    await db.backgroundJob.update({ where: { id: first }, data: {
      status: 'RUNNING', createdAt: new Date(Date.now() - 30 * 60_000), dedupeKey: dedupeKey.replace(/\d+$/, '1'),
    } });
    const artifactName = `${first}-1.pdf`;

    const second = await requestWhileLocked(actor, orders, async () => {
      await writePdfArtifact(artifactName, Buffer.from('%PDF-1.7\n'));
      await finish(first, { completed: 1, issues: [], artifactName });
    });

    expect(second).toBe(first);
  });

  it('等待入队锁期间首个任务带问题结束时，重新排一个任务', async () => {
    const actor = await admin();
    const orders = [`o-${randomUUID()}`];
    const first = await request(actor, orders);
    await db.backgroundJob.update({ where: { id: first }, data: { status: 'RUNNING' } });

    const second = await requestWhileLocked(actor, orders, () =>
      finish(first, { completed: 0, issues: [{ position: 1, message: '工单生成失败，请检查打印内容后重试' }] }));

    expect(second).not.toBe(first);
    expect((await jobsOf(actor)).filter((job) => job.status === 'PENDING').map((job) => job.id)).toEqual([second]);
  });

  it('不同顺序或不同账号是不同内容，各自排队', async () => {
    const actor = await admin();
    const other = await admin();
    const orders = [`o-${randomUUID()}`, `o-${randomUUID()}`];
    const ids = [await request(actor, orders), await request(actor, [...orders].reverse()), await request(other, orders)];
    expect(new Set(ids).size).toBe(3);
  });
});

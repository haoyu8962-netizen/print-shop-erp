import { randomUUID } from 'node:crypto';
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

  it('不同顺序或不同账号是不同内容，各自排队', async () => {
    const actor = await admin();
    const other = await admin();
    const orders = [`o-${randomUUID()}`, `o-${randomUUID()}`];
    const ids = [await request(actor, orders), await request(actor, [...orders].reverse()), await request(other, orders)];
    expect(new Set(ids).size).toBe(3);
  });
});

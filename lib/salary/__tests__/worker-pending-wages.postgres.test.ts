import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { db } from '@/lib/db';
import { assignedProduction, isolatedDatabase } from '@/lib/production/__tests__/fixtures/assigned-production';
import { getPieceworkSettlementDay, lockPieceworkSettlement } from '../piecework-settlement';
import { allocateProductionWages } from '../production-wages';
import { listWorkerPendingWages } from '../worker-pending-wages';

vi.mock('server-only', () => ({}));
vi.mock('@/lib/notification/dispatch', () => ({ dispatchNotification: vi.fn() }));

const pg = isolatedDatabase ? describe : describe.skip;
const facts = assignedProduction('worker_pending_wages');
/** 其他套件不使用的日期。 */
const day = '2026-11-29';
const nextDay = '2026-11-30';

type Worker = Awaited<ReturnType<typeof facts.newWorker>>;

async function completed(worker: Worker, workDate = day) {
  const { jobs: [job] } = await facts.releasedOrder([worker], day);
  await facts.register(job.id, 'BACKFILL', workDate);
  return job.id;
}
async function pending(worker: Worker, input: Parameters<typeof listWorkerPendingWages>[1] = {}) {
  const result = await listWorkerPendingWages(worker, input);
  return { total: result.total, rows: result.rows.map((row) => [row.jobId, row.workDate.toISOString().slice(0, 10), row.amount?.toFixed(2) ?? null]) };
}

pg.sequential('师傅待结算的完工提成 · isolated PostgreSQL', { timeout: 60_000 }, () => {
  beforeAll(facts.createAccounts);

  it('更正为没有实际生产后不再待结算，与管理端候选一致；重新登记后恢复，记录都保留', async () => {
    const worker = await facts.newWorker();
    const jobId = await completed(worker);
    expect(await pending(worker)).toEqual({ total: 1, rows: [[jobId, day, '200.00']] });

    await facts.correct(jobId);
    expect(await pending(worker)).toEqual({ total: 0, rows: [] });
    expect((await getPieceworkSettlementDay({ workDate: day, reporterId: worker.id })).candidates).toEqual([]);
    expect(await db.productionWageEntry.count({ where: { wage: { jobId } } })).toBe(2);

    await facts.register(jobId, 'BACKFILL', day);
    expect(await pending(worker)).toEqual({ total: 1, rows: [[jobId, day, '200.00']] });
    await lockPieceworkSettlement({ reporterId: worker.id, workDate: day, actor: facts.admin });
    expect(await pending(worker)).toEqual({ total: 0, rows: [] });
  });

  it('零元提成、待补录提成和重新参加的协作提成照常列出，未参加的协作师傅不列出', async () => {
    const [worker, helper] = [await facts.newWorker(), await facts.newWorker('协作师傅')];
    const jobId = await completed(worker);
    const allocate = async (amounts: Array<[Worker, string, boolean?]>) => allocateProductionWages({ jobId, requestKey: randomUUID(), reason: '核对提成',
      allocations: await Promise.all(amounts.map(async ([person, amount, rejoined]) => ({ workerId: person.id, amount, ...(rejoined ? { rejoined } : {}),
        expectedRevision: (await db.productionWage.findFirst({ where: { jobId, workerId: person.id } }))?.revision ?? -1 }))) }, facts.admin);
    await allocate([[worker, '0'], [helper, '15']]);
    expect(await pending(worker)).toEqual({ total: 1, rows: [[jobId, day, '0.00']] });

    await facts.correct(jobId);
    await facts.register(jobId, 'BACKFILL', day);
    expect((await pending(worker)).total).toBe(1);
    expect(await pending(helper)).toEqual({ total: 0, rows: [] });
    await allocate([[worker, '185'], [helper, '15', true]]);
    expect(await pending(helper)).toEqual({ total: 1, rows: [[jobId, day, '15.00']] });

    const { jobs: [unpriced] } = await facts.releasedOrder([worker], day);
    await db.productionJob.update({ where: { id: unpriced.id }, data: { manualPricing: true } });
    await facts.register(unpriced.id, 'BACKFILL', nextDay);
    expect(await pending(worker, { from: new Date(nextDay) })).toEqual({ total: 1, rows: [[unpriced.id, nextDay, null]] });
  });

  it('总数和分页都不计已更正的登记', async () => {
    const worker = await facts.newWorker();
    const jobIds: string[] = [];
    for (let index = 0; index < 21; index += 1) jobIds.push(await completed(worker));
    expect((await pending(worker, { page: '2' })).rows).toHaveLength(1);
    await facts.correct(jobIds[0]!);
    const result = await listWorkerPendingWages(worker, { page: '2' });
    expect([result.total, result.page, result.pageCount, result.rows.length]).toEqual([20, 1, 1, 20]);
    expect(result.rows.map((row) => row.jobId)).not.toContain(jobIds[0]);
  });

  it('只能查看本人的提成', async () => {
    await expect(listWorkerPendingWages({ id: facts.admin.id, role: 'ADMIN' }, {})).rejects.toThrow();
  });
});

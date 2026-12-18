import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { db } from '@/lib/db';
import { assignedProduction, isolatedDatabase } from '@/lib/production/__tests__/fixtures/assigned-production';
import { getPieceworkSettlementDay, lockPieceworkSettlement, lockPieceworkSettlementsForDate, type PieceworkSettlementBatchProgress } from '../piecework-settlement';
import { allocateProductionWages } from '../production-wages';
import { failSettlementsAfter } from './fixtures/settlement-fault';

vi.mock('server-only', () => ({}));
vi.mock('@/lib/notification/dispatch', () => ({ dispatchNotification: vi.fn() }));

const pg = isolatedDatabase ? describe : describe.skip;
const facts = assignedProduction('settlement_batch');
/** 其他套件不使用的日期。 */
const day = '2026-11-20';

const lockDay = (reporterId: string) => lockPieceworkSettlement({ reporterId, workDate: day, actor: facts.admin });
const settlements = (reporterIds: string[]) => db.pieceworkSettlement.findMany({ where: { reporterId: { in: reporterIds } }, orderBy: { id: 'asc' } });
const candidate = async (reporterId: string) => (await getPieceworkSettlementDay({ workDate: day, reporterId })).candidates[0];

/** 当日工资锁定后才补登记的生产。 */
async function lateRegistration() {
  const worker = await facts.newWorker();
  await facts.attendance(worker.id, day);
  await lockDay(worker.id);
  const { jobs: [job] } = await facts.releasedOrder([worker], day);
  await facts.register(job.id, 'BACKFILL', day, { confirmedSettledDay: true });
  return worker.id;
}
/** 当日工资锁定后上调的提成。 */
async function raisedCommission() {
  const worker = await facts.newWorker();
  const { jobs: [job] } = await facts.releasedOrder([worker], day);
  await facts.register(job.id, 'BACKFILL', day);
  await lockDay(worker.id);
  const wage = await db.productionWage.findFirstOrThrow({ where: { jobId: job.id } });
  await allocateProductionWages({ jobId: job.id, requestKey: randomUUID(), reason: '核对后上调提成',
    allocations: [{ workerId: worker.id, amount: '285', expectedRevision: wage.revision, expectedSettledAmount: wage.amount!.toFixed(2) }] }, facts.admin);
  return worker.id;
}

pg.sequential('批量锁定区分新结算与待补发 · isolated PostgreSQL', { timeout: 60_000 }, () => {
  beforeAll(facts.createAccounts);

  it('当日已锁定、仍待补发的师傅不计入新结算，重复执行结果不变', async () => {
    const owed = [await lateRegistration(), await raisedCommission()];
    const before = await settlements(owed);
    expect(before).toHaveLength(2);
    for (const workerId of owed) expect((await candidate(workerId)).obligations).toMatchObject([{ status: 'WAGES_DUE' }]);
    const ready = (await facts.newWorker()).id;
    await facts.attendance(ready, day);

    const mine = (rows: Array<{ reporterId: string }>) => rows.map(row => row.reporterId).filter(id => [...owed, ready].includes(id)).sort();
    const first = await lockPieceworkSettlementsForDate({ workDate: day, actor: facts.admin });
    expect(mine(first.settled)).toEqual([ready]);
    expect(mine(first.alreadyLocked)).toEqual([...owed].sort());
    const second = await lockPieceworkSettlementsForDate({ workDate: day, actor: facts.admin });
    expect(mine(second.settled)).toEqual([]);
    expect(mine(second.alreadyLocked)).toEqual([...owed].sort());

    // 原结算不变，补发事项仍然保留。
    expect(await settlements(owed)).toEqual(before);
    for (const workerId of owed) expect((await candidate(workerId)).obligations).toMatchObject([{ status: 'WAGES_DUE' }]);
  });

  it('待结算列表区分当日已锁定、只剩待办的师傅', async () => {
    const ready = (await facts.newWorker()).id;
    await facts.attendance(ready, day);
    expect(await candidate(ready)).toMatchObject({ settled: false, payableAmount: '100.00' });
    for (const owed of [await lateRegistration(), await raisedCommission()]) {
      expect(await candidate(owed)).toMatchObject({ settled: true, applies: false, payableAmount: '0.00', reportCount: 0 });
    }
  });

  describe('中途出现系统故障', () => {
    /** 单独使用一天，避免与上面的数据混在同一批次。 */
    const faultDay = '2026-11-05';
    const batch = () => lockPieceworkSettlementsForDate({ workDate: faultDay, actor: facts.admin });
    const attended = async () => { const { id } = await facts.newWorker(); await facts.attendance(id, faultDay); return id; };
    const run = (sql: string) => db.$executeRawUnsafe(sql);

    it('报出已锁定、出错和未处理的师傅，保留原异常，恢复后只补齐其余师傅', async () => {
      const workerIds = [await attended(), await attended(), await attended()];
      const restore = await failSettlementsAfter(run, workerIds, 1);
      let failure: { name?: string; cause?: unknown; partialResult?: PieceworkSettlementBatchProgress } = {};
      try {
        await batch().catch(error => { failure = error; });
      } finally { await restore(); }

      const [saved, ...others] = await settlements(workerIds);
      expect(others).toEqual([]);
      expect(failure.partialResult).toMatchObject({ settled: [{ reporterId: saved!.reporterId, payableAmount: '100.00' }], alreadyLocked: [], errors: [], notAttemptedCount: 1 });
      const interrupted = failure.partialResult!.interrupted.reporterId;
      expect(workerIds.filter(id => id !== saved!.reporterId)).toContain(interrupted);
      expect(failure.name).toBe('PieceworkSettlementBatchInterruptedError');
      expect(String(failure.cause)).toContain('settlement fault injection');
      // 进度会原样写入任务记录，必须能完整转为 JSON。
      expect(JSON.parse(JSON.stringify(failure.partialResult))).toEqual(failure.partialResult);

      const retried = await batch();
      expect(retried.settled.map(row => row.reporterId).sort()).toEqual(workerIds.filter(id => id !== saved!.reporterId).sort());
      expect(await settlements([saved!.reporterId])).toEqual([saved]);
      expect(await settlements(workerIds)).toHaveLength(3);
    });

    it('尚未锁定任何人时出错，也报出原因和未处理人数', async () => {
      const workerIds = [await attended(), await attended()];
      const restore = await failSettlementsAfter(run, workerIds, 0);
      try {
        await expect(batch()).rejects.toMatchObject({ partialResult: { settled: [], errors: [], notAttemptedCount: 1 } });
      } finally { await restore(); }
      expect(await settlements(workerIds)).toEqual([]);
      expect((await batch()).settled).toHaveLength(2);
    });
  });
});

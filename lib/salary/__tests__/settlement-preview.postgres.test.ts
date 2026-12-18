import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { db } from '@/lib/db';
import { assignedProduction, isolatedDatabase } from '@/lib/production/__tests__/fixtures/assigned-production';
import { getPieceworkSettlementDay, lockPieceworkSettlement, lockPieceworkSettlementsForDate } from '../piecework-settlement';
import { allocateProductionWages } from '../production-wages';

vi.mock('server-only', () => ({}));
vi.mock('@/lib/notification/dispatch', () => ({ dispatchNotification: vi.fn() }));

const pg = isolatedDatabase ? describe : describe.skip;
const facts = assignedProduction('settlement_preview');
/** 其他套件不使用的日期。 */
const day = '2026-11-26';

async function preview(reporterId: string) {
  const { candidates: [row] } = await getPieceworkSettlementDay({ workDate: day, reporterId });
  return { basis: row.previewBasis, payableAmount: row.payableAmount };
}
async function price(jobId: string, workerId: string, amount: string) {
  const wage = await db.productionWage.findFirstOrThrow({ where: { jobId } });
  await allocateProductionWages({ jobId, requestKey: randomUUID(), reason: '核对本次提成', allocations: [{ workerId, amount, expectedRevision: wage.revision }] }, facts.admin);
}
/** 已登记完工、提成 200 元且有半天出勤的师傅。 */
async function pricedWorker() {
  const worker = await facts.newWorker();
  await facts.attendance(worker.id, day);
  const { jobs: [job] } = await facts.releasedOrder([worker], day);
  await db.productionJob.update({ where: { id: job.id }, data: { manualPricing: true } });
  await facts.register(job.id, 'BACKFILL', day);
  await price(job.id, worker.id, '200');
  return { worker, jobId: job.id };
}
const lock = (reporterId: string, confirmed?: { basis: string; payableAmount: string }) =>
  lockPieceworkSettlement({ reporterId, workDate: day, actor: facts.admin, preview: confirmed });
const settlements = (reporterId: string) => db.pieceworkSettlement.count({ where: { reporterId } });

pg.sequential('锁定前核对确认过的工资 · isolated PostgreSQL', { timeout: 60_000 }, () => {
  beforeAll(facts.createAccounts);

  it('没有变化时按确认的金额锁定，重复提交返回同一结算', async () => {
    const { worker } = await pricedWorker();
    const confirmed = await preview(worker.id);
    expect(confirmed.payableAmount).toBe('200.00');
    const first = await lock(worker.id, confirmed);
    expect(first).toMatchObject({ payableAmount: '200.00', idempotentReplay: false });
    expect(await lock(worker.id, confirmed)).toMatchObject({ id: first.id, idempotentReplay: true });
  });

  it('改提成、改考勤或补登记后，原确认不能锁定，重新核对后可以锁定', async () => {
    const { worker, jobId } = await pricedWorker();
    const changes: Array<[() => Promise<unknown>, string]> = [
      [() => price(jobId, worker.id, '285'), '285.00'],
      [() => db.attendance.updateMany({ where: { workerId: worker.id }, data: { workUnits: 1 } }), '285.00'],
      [async () => {
        const { jobs: [job] } = await facts.releasedOrder([worker], day);
        await db.productionJob.update({ where: { id: job.id }, data: { manualPricing: true } });
        await facts.register(job.id, 'BACKFILL', day);
        await price(job.id, worker.id, '15');
      }, '300.00'],
    ];
    for (const [change, payable] of changes) {
      const confirmed = await preview(worker.id);
      await change();
      await expect(lock(worker.id, confirmed)).rejects.toMatchObject({ code: 'PREVIEW_CHANGED' });
      expect(await settlements(worker.id)).toBe(0);
      expect((await preview(worker.id)).payableAmount).toBe(payable);
    }
    expect((await lock(worker.id, await preview(worker.id))).payableAmount).toBe('300.00');
  });

  it('已被批量锁定为其他金额时，不把原确认当作已完成', async () => {
    const { worker, jobId } = await pricedWorker();
    const confirmed = await preview(worker.id);
    await price(jobId, worker.id, '285');
    const batch = await lockPieceworkSettlementsForDate({ workDate: day, actor: facts.admin });
    expect(batch.settled.find(row => row.reporterId === worker.id)?.payableAmount).toBe('285.00');
    await expect(lock(worker.id, confirmed)).rejects.toThrow('应发 285.00 元，与确认时的 200.00 元不同');
    expect(await settlements(worker.id)).toBe(1);
  });
});

import { beforeAll, describe, expect, it, vi } from 'vitest';
import { db } from '@/lib/db';
import { getPieceworkSettlementDay, lockPieceworkSettlement } from '@/lib/salary/piecework-settlement';
import { reviewProductionFact } from '../fact-review';
import { activateProductionOperationsInTx } from '../operation-materialization-service';
import { listProductionWageObligations } from '../wage-obligations';
import { assignedProduction, isolatedDatabase } from './fixtures/assigned-production';

vi.mock('server-only', () => ({}));
vi.mock('@/lib/notification/dispatch', () => ({ dispatchNotification: vi.fn() }));

const pg = isolatedDatabase ? describe : describe.skip;
const facts = assignedProduction('continued_start');
/** 原下发日，其他套件不使用。 */
const day = '2026-11-10';
const dayBefore = '2026-11-09';

async function review(jobId: string, mode: Parameters<typeof reviewProductionFact>[0]['mode'], extra: Partial<Parameters<typeof reviewProductionFact>[0]> = {}) {
  const row = await db.productionFactReview.findUnique({ where: { jobId } });
  return reviewProductionFact({ jobId, jobRevision: (await facts.jobOf(jobId)).revision, reviewRevision: row?.revision ?? -1, mode, reason: '核对原始生产记录',
    ...(mode === 'UNPRODUCED' ? { notActuallyProduced: true } : {}), ...extra }, facts.admin);
}
const reviewOf = (jobId: string) => db.productionFactReview.findUniqueOrThrow({ where: { jobId } });
const ymd = (value: Date) => value.toISOString().slice(0, 10);

/** 在 day 下发后连续两次只改交期，新版任务承接原任务。 */
async function continued() {
  const worker = await facts.newWorker();
  const { orderId } = await facts.releasedOrder([worker], day);
  await facts.changePromisedDate(orderId, '2026-12-28');
  const [job] = await facts.changePromisedDate(orderId, '2026-12-29');
  expect(job.status).toBe('PENDING');
  return { worker, orderId, job };
}

pg.sequential('只改交期后沿用原下发日 · isolated PostgreSQL', { timeout: 60_000 }, () => {
  beforeAll(facts.createAccounts);

  it('原下发日工资已结算，补登记后可以据证关闭待补工资', async () => {
    const { worker, job } = await continued();
    await facts.attendance(worker.id, day);
    const receipt = await lockPieceworkSettlement({ reporterId: worker.id, workDate: day, actor: facts.admin });
    const frozen = await db.pieceworkSettlement.findUniqueOrThrow({ where: { id: receipt.id } });
    await facts.register(job.id, 'BACKFILL', day, { confirmedSettledDay: true });
    expect((await reviewOf(job.id)).status).toBe('WAGES_DUE');
    await review(job.id, 'DISMISS_WAGE');
    const closed = await reviewOf(job.id);
    expect([closed.status, ymd(closed.periodStart), ymd(closed.periodEnd)]).toEqual(['DISMISSED', day, day]);
    expect(await listProductionWageObligations(db, { workerId: worker.id })).toEqual([]);
    expect(await facts.jobOf(job.id)).toMatchObject({ status: 'COMPLETED', workDate: new Date(`${day}T00:00:00Z`) });
    expect(await db.pieceworkSettlement.findUniqueOrThrow({ where: { id: receipt.id } })).toEqual(frozen);
  });

  it('承接后再改实物，历史核对默认从原下发日开始，期间内的日结要等核对完成', async () => {
    const { worker, orderId, job } = await continued();
    await facts.attendance(worker.id, day);
    await review(job.id, 'UNPRODUCED');
    expect(ymd((await reviewOf(job.id)).periodStart)).toBe(day);
    await db.$transaction(async tx => {
      const { workOrderVersion } = await tx.order.findUniqueOrThrow({ where: { id: orderId } });
      await tx.orderItem.updateMany({ where: { orderId }, data: { quantity: 1300 } });
      await tx.orderPackagingGroup.updateMany({ where: { orderId }, data: { actualBagCount: 1300 } });
      await tx.order.update({ where: { id: orderId }, data: { workOrderVersion: workOrderVersion + 1 } });
      await activateProductionOperationsInTx(tx, orderId, facts.admin, undefined, { targetStatus: 'RELEASED', allowVersionRematerialization: true });
    });
    await expect(review(job.id, 'OPEN', { periodStart: dayBefore })).rejects.toThrow('核对期间须在原任务下发至今天之间');
    await review(job.id, 'OPEN');
    expect(ymd((await reviewOf(job.id)).periodStart)).toBe(day);
    expect((await getPieceworkSettlementDay({ workDate: day, reporterId: worker.id })).candidates).toMatchObject([{ obligations: [{ jobId: job.id, status: 'REVIEW' }] }]);
    await expect(lockPieceworkSettlement({ reporterId: worker.id, workDate: day, actor: facts.admin })).rejects.toThrow('存在待核对历史生产');
    // 未完成的核对会延续到今天，同库其他套件批量日结时会遇到它，因此在这里完成核对。
    await review(job.id, 'UNPRODUCED');
    expect((await reviewOf(job.id)).status).toBe('UNPRODUCED');
    expect(await db.productionFactReview.count({ where: { job: { workerId: worker.id }, status: { in: ['OPEN', 'CONFLICT'] } } })).toBe(0);
  });
});

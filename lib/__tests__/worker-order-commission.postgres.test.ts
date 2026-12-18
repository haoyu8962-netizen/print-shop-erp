import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { db } from '@/lib/db';
import { assignedProduction, isolatedDatabase } from '@/lib/production/__tests__/fixtures/assigned-production';
import { reviewProductionFact } from '@/lib/production/fact-review';
import { getPieceworkSettlementDay, lockPieceworkSettlement } from '@/lib/salary/piecework-settlement';
import { allocateProductionWages } from '@/lib/salary/production-wages';
import { listWorkerOrders } from '../worker-portal';

vi.mock('server-only', () => ({}));
vi.mock('@/lib/notification/dispatch', () => ({ dispatchNotification: vi.fn() }));

const pg = isolatedDatabase ? describe : describe.skip;
const facts = assignedProduction('worker_order_commission');
/** 其他套件不使用的日期。 */
const day = '2026-11-12';

async function cardOf(workerId: string, orderId: string) {
  const { rows } = await listWorkerOrders({ id: workerId, role: 'WORKER' });
  const { completedOperationCount, operationCount, pieceworkAmount, pendingPricingCount, wagesDueCount, closedWagesCount } = rows.find(row => row.id === orderId)!;
  return { steps: `${completedOperationCount}/${operationCount}`, pieceworkAmount, pendingPricingCount, wagesDueCount, closedWagesCount };
}
const settled = { pendingPricingCount: 0, wagesDueCount: 0, closedWagesCount: 0 };
const wageOf = (jobId: string, workerId: string) => db.productionWage.findFirstOrThrow({ where: { jobId, workerId } });
async function allocate(jobId: string, rows: Array<{ workerId: string; amount: string; expectedSettledAmount?: string }>) {
  const wages = await db.productionWage.findMany({ where: { jobId } });
  return allocateProductionWages({ jobId, requestKey: randomUUID(), reason: '核对本次提成', allocations: rows.map(row => ({ ...row, expectedRevision: wages.find(wage => wage.workerId === row.workerId)?.revision ?? -1 })) }, facts.admin);
}

pg.sequential('师傅工单的本人提成 · isolated PostgreSQL', { timeout: 60_000 }, () => {
  beforeAll(facts.createAccounts);

  it('原日结算后补登记：显示待补发而不是零元，关闭后标明已关闭', async () => {
    const worker = await facts.newWorker();
    const { orderId, jobs: [job] } = await facts.releasedOrder([worker], day);
    await facts.attendance(worker.id, day);
    await lockPieceworkSettlement({ reporterId: worker.id, workDate: day, actor: facts.admin });
    await facts.register(job.id, 'BACKFILL', day, { confirmedSettledDay: true });
    expect(await cardOf(worker.id, orderId)).toEqual({ ...settled, steps: '1/1', pieceworkAmount: null, wagesDueCount: 1 });
    const review = await db.productionFactReview.findUniqueOrThrow({ where: { jobId: job.id } });
    await reviewProductionFact({ jobId: job.id, jobRevision: (await facts.jobOf(job.id)).revision, reviewRevision: review.revision, mode: 'DISMISS_WAGE', reason: '已线下付清' }, facts.admin);
    expect(await cardOf(worker.id, orderId)).toEqual({ ...settled, steps: '1/1', pieceworkAmount: null, closedWagesCount: 1 });
  });

  it('人工待补价不显示零元，与已确认的零元区分', async () => {
    const worker = await facts.newWorker();
    const { orderId, jobs: [job] } = await facts.releasedOrder([worker], day);
    await db.productionJob.update({ where: { id: job.id }, data: { manualPricing: true } });
    await facts.register(job.id, 'BACKFILL', day);
    expect((await wageOf(job.id, worker.id)).amount).toBeNull();
    expect(await cardOf(worker.id, orderId)).toEqual({ ...settled, steps: '1/1', pieceworkAmount: null, pendingPricingCount: 1 });
    await allocate(job.id, [{ workerId: worker.id, amount: '0' }]);
    expect(await cardOf(worker.id, orderId)).toEqual({ ...settled, steps: '1/1', pieceworkAmount: '0.00' });
  });

  it('同单其他任务中的协作提成计入本人金额，步骤仍按本人任务计算', async () => {
    const first = await facts.newWorker('甲师傅'); const second = await facts.newWorker('乙师傅');
    const { orderId, jobs: [own, other] } = await facts.releasedOrder([first, second], day);
    await facts.register(own.id, 'BACKFILL', day);
    await facts.register(other.id, 'BACKFILL', day);
    await allocate(own.id, [{ workerId: first.id, amount: '120' }]);
    await allocate(other.id, [{ workerId: second.id, amount: '170' }, { workerId: first.id, amount: '15' }]);
    expect(await cardOf(first.id, orderId)).toEqual({ ...settled, steps: '1/1', pieceworkAmount: '135.00' });
    expect(await cardOf(second.id, orderId)).toEqual({ ...settled, steps: '1/1', pieceworkAmount: '170.00' });
    expect((await getPieceworkSettlementDay({ workDate: day, reporterId: first.id })).candidates[0].reportAmount).toBe('135.00');
    expect((await lockPieceworkSettlement({ reporterId: first.id, workDate: day, actor: facts.admin })).payableAmount).toBe('135.00');
    // 该日已结算后再上调协作提成，增加部分另记待补发。
    await allocate(other.id, [{ workerId: second.id, amount: '170' }, { workerId: first.id, amount: '25', expectedSettledAmount: '15.00' }]);
    expect(await cardOf(first.id, orderId)).toEqual({ ...settled, steps: '1/1', pieceworkAmount: '135.00', wagesDueCount: 1 });
    expect(await cardOf(second.id, orderId)).toEqual({ ...settled, steps: '1/1', pieceworkAmount: '170.00' });
  });
});

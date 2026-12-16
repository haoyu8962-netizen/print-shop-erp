import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { db } from '@/lib/db';
import { lockPieceworkSettlement } from '@/lib/salary/piecework-settlement';
import { allocateProductionWages } from '@/lib/salary/production-wages';
import { assignedProduction, isolatedDatabase } from './fixtures/assigned-production';

vi.mock('server-only', () => ({}));
vi.mock('@/lib/notification/dispatch', () => ({ dispatchNotification: vi.fn() }));

const pg = isolatedDatabase ? describe : describe.skip;
const facts = assignedProduction('correct_registration_next_day');
/** 其他套件不使用的日期。 */
const firstDay = '2026-11-21';
const nextDay = '2026-11-22';
const onDay = (workDate: string) => ({ workDate: new Date(`${workDate}T00:00:00Z`) });
const wagesOf = (jobId: string, workDate: string) => db.productionWage.findMany({ where: { jobId, ...onDay(workDate) }, include: { entries: { orderBy: { createdAt: 'asc' } } }, orderBy: { workerId: 'asc' } });

/** 首日误登记已更正，次日又登记了一次。 */
async function registeredTwice(settleFirstDay: boolean) {
  const worker = await facts.newWorker();
  const { jobs: [job] } = await facts.releasedOrder([worker], firstDay);
  await facts.register(job.id, 'BACKFILL', firstDay);
  await facts.correct(job.id);
  if (settleFirstDay) {
    await facts.attendance(worker.id, firstDay);
    expect((await lockPieceworkSettlement({ reporterId: worker.id, workDate: firstDay, actor: facts.admin })).payableAmount).toBe('100.00');
  }
  await facts.register(job.id, 'BACKFILL', nextDay);
  expect((await wagesOf(job.id, nextDay)).map(wage => wage.amount?.toFixed(2))).toEqual(['200.00']);
  return { worker, jobId: job.id };
}

pg.sequential('跨日更正误登记 · isolated PostgreSQL', { timeout: 60_000 }, () => {
  beforeAll(facts.createAccounts);

  it.each([['已结算', true], ['未结算', false]])('首日零元更正%s时，次日误登记仍可更正，首日记录不变', async (_label, settle) => {
    const { worker, jobId } = await registeredTwice(settle);
    const before = await wagesOf(jobId, firstDay);
    const settlements = await db.pieceworkSettlement.findMany({ where: { reporterId: worker.id } });
    await facts.correct(jobId);
    expect(await facts.jobOf(jobId)).toMatchObject({ status: 'PENDING', completedQty: null, workDate: null });
    expect(await wagesOf(jobId, firstDay)).toEqual(before);
    expect(await db.pieceworkSettlement.findMany({ where: { reporterId: worker.id } })).toEqual(settlements);
    expect((await wagesOf(jobId, nextDay)).map(wage => [wage.amount?.toFixed(2), wage.entries.map(entry => entry.amount.toFixed(2))])).toEqual([['0.00', ['200.00', '-200.00']]]);
  });

  it('次日工资已结算时，本人和协作师傅任何一方都不能更正', async () => {
    const { worker, jobId } = await registeredTwice(true);
    const helper = await facts.newWorker('协作师傅');
    const [wage] = await wagesOf(jobId, nextDay);
    await allocateProductionWages({ jobId, requestKey: randomUUID(), reason: '核对本次提成', allocations: [{ workerId: worker.id, amount: '150', expectedRevision: wage.revision }, { workerId: helper.id, amount: '50', expectedRevision: -1 }] }, facts.admin);
    await lockPieceworkSettlement({ reporterId: helper.id, workDate: nextDay, actor: facts.admin });
    await expect(facts.correct(jobId)).rejects.toThrow('已结算');
    expect((await facts.jobOf(jobId)).status).toBe('COMPLETED');
  });

  it('数据库只放行本次登记日期未结算且各日工资均已冲回的更正', async () => {
    const { worker, jobId } = await registeredTwice(true);
    const job = await facts.jobOf(jobId);
    const reopen = () => db.$transaction(async tx => {
      await tx.orderLog.create({ data: { orderId: job.orderId, operatorId: facts.admin.id, action: 'PRODUCTION_ERROR_CORRECTED', changedFields: { jobId, correctionRevision: job.revision + 1 } } });
      await tx.productionJob.update({ where: { id: jobId }, data: { status: 'PENDING', revision: { increment: 1 }, completedQty: null, completedAt: null, workDate: null } });
    });
    // 次日提成尚未冲回。
    await expect(reopen()).rejects.toThrow('Completed production is immutable without an unsettled error correction');
    await lockPieceworkSettlement({ reporterId: worker.id, workDate: nextDay, actor: facts.admin });
    await expect(reopen()).rejects.toThrow();
    expect((await facts.jobOf(jobId)).status).toBe('COMPLETED');
  });
});

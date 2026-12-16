import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { updateUser } from '@/lib/account';
import { db } from '@/lib/db';
import { assignedProduction, isolatedDatabase } from '@/lib/production/__tests__/fixtures/assigned-production';
import { getPieceworkSettlementDay, lockPieceworkSettlement } from '../piecework-settlement';
import { allocateProductionWages } from '../production-wages';

vi.mock('server-only', () => ({}));
vi.mock('@/lib/notification/dispatch', () => ({ dispatchNotification: vi.fn() }));

const pg = isolatedDatabase ? describe : describe.skip;
const facts = assignedProduction('role_changed_allocation');
/** 其他套件不使用的日期。 */
const day = '2026-11-16';

async function allocate(jobId: string, rows: Array<{ workerId: string; amount: string; expectedSettledAmount?: string }>) {
  const wages = await db.productionWage.findMany({ where: { jobId } });
  return allocateProductionWages({ jobId, requestKey: randomUUID(), reason: '核对本次提成', allocations: rows.map(row => ({ ...row, expectedRevision: wages.find(wage => wage.workerId === row.workerId)?.revision ?? -1 })) }, facts.admin);
}
/** 已完工、提成待补录的任务。 */
async function unpricedJob(...workers: Array<{ id: string; role: 'WORKER' }>) {
  const { jobs: [job] } = await facts.releasedOrder(workers, day);
  await db.productionJob.update({ where: { id: job.id }, data: { manualPricing: true } });
  await facts.register(job.id, 'BACKFILL', day);
  expect((await db.productionWage.findFirstOrThrow({ where: { jobId: job.id } })).amount).toBeNull();
  return job.id;
}

pg.sequential('师傅调岗后核定原提成 · isolated PostgreSQL', { timeout: 60_000 }, () => {
  beforeAll(facts.createAccounts);

  it('调为销售后仍可补录并结算原工作日提成，结算后上调记待补发', async () => {
    const worker = await facts.newWorker('调岗师傅');
    const jobId = await unpricedJob(worker);
    await updateUser(worker.id, { displayName: '调岗师傅', role: 'SALES' }, facts.admin);
    await allocate(jobId, [{ workerId: worker.id, amount: '125' }]);
    const wage = await db.productionWage.findFirstOrThrow({ where: { jobId }, include: { entries: true } });
    expect([wage.amount?.toFixed(2), wage.entries.map(entry => entry.amount.toFixed(2))]).toEqual(['125.00', ['125.00']]);
    expect((await getPieceworkSettlementDay({ workDate: day, reporterId: worker.id })).candidates).toMatchObject([{ reporterName: '调岗师傅', reportAmount: '125.00', pendingPricing: 0 }]);
    expect((await lockPieceworkSettlement({ reporterId: worker.id, workDate: day, actor: facts.admin })).payableAmount).toBe('125.00');
    await allocate(jobId, [{ workerId: worker.id, amount: '130', expectedSettledAmount: '125.00' }]);
    expect(await db.productionWageSupplement.findMany({ where: { jobId }, select: { workerId: true, status: true } })).toEqual([{ workerId: worker.id, status: 'DUE' }]);
    expect((await db.user.findUniqueOrThrow({ where: { id: worker.id } })).role).toBe('SALES');
  });

  it('后来修改的离职日期不影响已登记的参与人', async () => {
    const worker = await facts.newWorker('离职师傅');
    const jobId = await unpricedJob(worker);
    await updateUser(worker.id, { displayName: '离职师傅', role: 'WORKER', workerType: 'MACHINE', machineType: 'HAND_PRESS', employmentType: 'FULL_TIME', employmentEndDate: new Date('2026-11-01T00:00:00Z') }, facts.admin);
    await allocate(jobId, [{ workerId: worker.id, amount: '125' }]);
    expect((await db.productionWage.findFirstOrThrow({ where: { jobId } })).amount?.toFixed(2)).toBe('125.00');
  });

  it('已登记的协作师傅调岗后可继续核定，未登记过的非师傅仍不能新增', async () => {
    const owner = await facts.newWorker('负责人'); const helper = await facts.newWorker('协作师傅'); const outsider = await facts.newWorker('未参加人员');
    const jobId = await unpricedJob(owner);
    await allocate(jobId, [{ workerId: owner.id, amount: '100' }, { workerId: helper.id, amount: '20' }]);
    for (const [id, displayName] of [[helper.id, '协作师傅'], [outsider.id, '未参加人员']]) await updateUser(id, { displayName, role: 'SALES' }, facts.admin);
    await allocate(jobId, [{ workerId: owner.id, amount: '95' }, { workerId: helper.id, amount: '25' }]);
    await expect(allocate(jobId, [{ workerId: owner.id, amount: '95' }, { workerId: helper.id, amount: '20' }, { workerId: outsider.id, amount: '5' }]))
      .rejects.toThrow('参与人或生产日期无效');
    const wages = await db.productionWage.findMany({ where: { jobId }, select: { workerId: true, amount: true } });
    expect(Object.fromEntries(wages.map(wage => [wage.workerId, wage.amount?.toFixed(2)]))).toEqual({ [owner.id]: '95.00', [helper.id]: '25.00' });
  });
});

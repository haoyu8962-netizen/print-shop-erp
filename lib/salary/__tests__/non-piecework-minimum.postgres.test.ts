import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import type { Prisma } from '@/generated/prisma/client';
import { db } from '@/lib/db';
import { todayShanghai } from '@/lib/dashboard/shanghai-clock';
import { publishProductionDispatch } from '@/lib/production/dispatch';
import { currentDispatchTargets } from '@/lib/production/dispatch-targets';
import { registerProductionCompletion } from '@/lib/production/completion-registration';
import { completeOrderProductionAtPlan } from '@/lib/production/planned-completion';
import { correctProductionRegistration } from '@/lib/production/correct-registration';
import { getPieceworkSettlementDay, lockPieceworkSettlement, lockPieceworkSettlementsForDate } from '../piecework-settlement';

vi.mock('server-only', () => ({}));
vi.mock('@/lib/notification/dispatch', () => ({ dispatchNotification: vi.fn() }));

const url = process.env.DATABASE_URL;
const isolated = !!url && url === process.env.E2E_DATABASE_URL && new URL(url).pathname.slice(1) === process.env.E2E_DATABASE_CONFIRM_DATABASE && /_e2e_/.test(new URL(url).pathname);
const pg = isolated ? describe : describe.skip;
const prefix = `progress_floor_${randomUUID().replaceAll('-', '')}`;
const admin = { id: `${prefix}_admin`, role: 'ADMIN' as const, displayName: '日薪管理员', username: `${prefix}_admin` };
const day = todayShanghai();
const tomorrow = () => new Date(Date.now() + 86400000);
/** 批量锁定会结算全库当日所有师傅，只能用其他套件不使用的过去日期。 */
const batchDay = '2026-11-03';

async function newWorker() {
  const id = `${prefix}_${randomUUID()}`;
  await db.user.create({ data: { id, username: id, password: 'not-a-login-hash', displayName: '开机师傅', role: 'WORKER', workerType: 'MACHINE', machineType: 'WINDMILL', employmentType: 'FULL_TIME' } });
  return { id, role: 'WORKER' as const };
}

/** 专版烫金与另一道厂内工艺分别派给两名师傅，返回两人的生产任务。 */
async function released(craftCode: string, foilWorker: { id: string }, craftWorker: { id: string }, quantity = 5000) {
  const foil = await db.craft.findUniqueOrThrow({ where: { code: 'FLAT_FOIL_SINGLE' } });
  const craft = await db.craft.findUniqueOrThrow({ where: { code: craftCode } });
  const order = await db.order.create({ data: { orderNo: `FLOOR-${randomUUID()}`, customName: '非计件日薪验收', submitterId: `${prefix}_sales`, createdById: admin.id, submitterRole: 'SALES', settlementType: 'EXTERNAL_SALES',
    status: 'CONFIRMED', pricingStatus: 'ADMIN_CONFIRMED', pricingConfirmedAt: new Date(), pricingConfirmedById: admin.id, confirmedFee: '100', totalAmount: '100',
    items: { create: { name: '验收款', sequence: 1, quantity, craft: 'FULL', pricingRoute: 'CUSTOM_SINGLE_FLAT_FOIL', productStructure: 'STANDARD_ENVELOPE', foilTechnique: 'FLAT', frontFoilColors: ['亚金'], crafts: [foil.id, craft.id], paperType: '珠光纸' } } }, include: { items: true } });
  await db.orderPackagingGroup.create({ data: { orderId: order.id, sequence: 1, mode: 'SINGLE_STYLE', actualBagCount: quantity, lines: { create: { orderItemId: order.items[0].id, unitsPerBag: 1 } } } });
  const { targets } = await currentDispatchTargets(db, order.id);
  await publishProductionDispatch({ requestKey: randomUUID(), orders: [{ id: order.id, revision: order.revision, version: order.workOrderVersion,
    assignments: Object.fromEntries(targets.map(target => [target.key, target.craftId ? craftWorker.id : foilWorker.id])) }] }, admin);
  const craftJob = await db.productionJob.findFirstOrThrow({ where: { orderId: order.id, progressStepId: { not: null } } });
  const foilJob = await db.productionJob.findFirstOrThrow({ where: { orderId: order.id, operationId: { not: null } } });
  return { order, craftJob, foilJob };
}

const complete = (job: { id: string; revision: number }, worker: { id: string; role: 'WORKER' }) =>
  registerProductionCompletion({ jobId: job.id, revision: job.revision, quantity: '5000', mode: 'COMPLETE', reason: '' }, worker);

/** 把任务的下发时间前移到批量日期，再由管理员按该日补登记。 */
async function backfillOnBatchDay(job: { id: string; revision: number }) {
  const { snapshot } = await db.productionJob.findUniqueOrThrow({ where: { id: job.id }, select: { snapshot: true } });
  await db.productionJob.update({ where: { id: job.id }, data: { snapshot: { ...(snapshot as Prisma.JsonObject), productionStartedAt: `${batchDay}T01:00:00.000Z` } } });
  await registerProductionCompletion({ jobId: job.id, revision: job.revision, quantity: '5000', mode: 'BACKFILL', workDate: batchDay, reason: '补录当日生产' }, admin);
}

async function completeAtPlan(orderId: string) {
  const order = await db.order.findUniqueOrThrow({ where: { id: orderId } });
  const expectedProductionJobs = await db.productionJob.findMany({ where: { orderId, workOrderVersion: order.workOrderVersion, status: 'PENDING' }, select: { id: true, revision: true } });
  return completeOrderProductionAtPlan({ orderId, expectedRevision: order.revision, expectedWorkOrderVersion: order.workOrderVersion, expectedProductionJobs, idempotencyKey: randomUUID() }, admin);
}

async function fullDayLeave(workerId: string) {
  await db.attendance.create({ data: { workerId, date: new Date(`${day}T00:00:00Z`), createdById: admin.id, roleSnapshot: 'WORKER', workerTypeSnapshot: 'MACHINE', workUnits: 0, leaveUnits: 1, leaveType: '事假' } });
}

pg.sequential('非计件生产的日薪保底 · isolated PostgreSQL', { timeout: 30_000 }, () => {
  beforeAll(async () => {
    await db.user.create({ data: { ...admin, password: 'not-a-login-hash' } });
    await db.user.create({ data: { id: `${prefix}_sales`, username: `${prefix}_sales`, displayName: '验收销售', role: 'SALES', password: 'not-a-login-hash' } });
  });

  it.each(['EMBOSS', 'BUMP'])('只完成 %s、无出勤的师傅：预览与锁定均为 100 元，且不产生提成', async code => {
    const worker = await newWorker();
    const { order, craftJob } = await released(code, await newWorker(), worker);
    await complete(craftJob, worker);
    expect(await db.productionWage.count({ where: { workerId: worker.id } })).toBe(0);
    expect((await getPieceworkSettlementDay({ workDate: day, reporterId: worker.id })).candidates).toMatchObject([
      { reporterId: worker.id, reportAmount: '0.00', adjustmentAmount: '100.00', payableAmount: '100.00', reportCount: 0, orderCount: 1, operationCounts: { [craftJob.label]: 1 } }]);
    const receipt = await lockPieceworkSettlement({ reporterId: worker.id, workDate: day, actor: admin, now: tomorrow() });
    expect(receipt).toMatchObject({ reportAmount: '0.00', adjustmentAmount: '100.00', payableAmount: '100.00' });
    const frozen = await db.pieceworkSettlement.findUniqueOrThrow({ where: { id: receipt.id } });
    expect(frozen.snapshot).toMatchObject({ dailyMinimum: { applies: true, eligibility: 'PRODUCTION', production: [{ jobId: craftJob.id, orderId: order.id, completedQty: '5000', recordSource: 'WORKER_SCAN' }] } });
    expect((await getPieceworkSettlementDay({ workDate: day, reporterId: worker.id })).candidates).toEqual([]);
    expect((await lockPieceworkSettlement({ reporterId: worker.id, workDate: day, actor: admin, now: tomorrow() })).idempotentReplay).toBe(true);
  });

  it('批量锁定能发现只有非计件生产的师傅，重复执行不再计入', async () => {
    const worker = await newWorker();
    const { craftJob } = await released('EMBOSS', await newWorker(), worker);
    await backfillOnBatchDay(craftJob);
    // 当天刚登记的其他师傅不在批量日期内，工资不能被锁定。
    const bystander = await newWorker();
    const today = await released('EMBOSS', await newWorker(), bystander);
    await complete(today.craftJob, bystander);
    const first = await lockPieceworkSettlementsForDate({ workDate: batchDay, actor: admin });
    expect(first.settled.find(row => row.reporterId === worker.id)).toMatchObject({ payableAmount: '100.00' });
    const second = await lockPieceworkSettlementsForDate({ workDate: batchDay, actor: admin });
    expect(second.settled.some(row => row.reporterId === worker.id)).toBe(false);
    expect(await db.pieceworkSettlement.count({ where: { reporterId: worker.id } })).toBe(1);
    expect(await db.pieceworkSettlement.count({ where: { reporterId: bystander.id } })).toBe(0);
  });

  it('只派工未完成，或误登记已撤销的师傅不领取日薪', async () => {
    const pending = await newWorker(); const reversed = await newWorker();
    await released('EMBOSS', await newWorker(), pending);
    const { craftJob } = await released('EMBOSS', await newWorker(), reversed);
    await complete(craftJob, reversed);
    const done = await db.productionJob.findUniqueOrThrow({ where: { id: craftJob.id } });
    await correctProductionRegistration({ jobId: done.id, revision: done.revision, requestKey: randomUUID(), reason: '误登记，未生产', notActuallyProduced: true }, admin);
    for (const worker of [pending, reversed]) {
      expect((await getPieceworkSettlementDay({ workDate: day, reporterId: worker.id })).candidates).toEqual([]);
      await expect(lockPieceworkSettlement({ reporterId: worker.id, workDate: day, actor: admin, now: tomorrow() })).rejects.toMatchObject({ code: 'NO_REPORTS' });
    }
  });

  it('同日另有提成时按合计补足，不重复发放保底', async () => {
    const worker = await newWorker();
    const { craftJob, foilJob } = await released('EMBOSS', worker, worker, 1000);
    for (const job of [craftJob, foilJob]) await registerProductionCompletion({ jobId: job.id, revision: job.revision, quantity: '1000', mode: 'COMPLETE', reason: '' }, worker);
    const wage = await db.productionWage.findFirstOrThrow({ where: { workerId: worker.id } });
    expect(wage.amount!.gt(0) && wage.amount!.lt(100)).toBe(true);
    const receipt = await lockPieceworkSettlement({ reporterId: worker.id, workDate: day, actor: admin, now: tomorrow() });
    expect(receipt).toMatchObject({ reportAmount: wage.amount!.toFixed(2), payableAmount: '100.00' });
  });

  it('旧进度报工的合格数量同样是发薪依据，仅有不良数不是', async () => {
    const worker = await newWorker(); const defectOnly = await newWorker();
    const { craftJob } = await released('EMBOSS', await newWorker(), await newWorker());
    for (const [reporter, completedQty] of [[worker, '20'], [defectOnly, '0']] as const) await db.$transaction(async tx => {
      await tx.order.update({ where: { id: craftJob.orderId }, data: { simpleProduction: false } });
      await tx.productionProgressReport.create({ data: { progressStepId: craftJob.progressStepId!, reporterId: reporter.id, completedQty, defectQty: '3', idempotencyKey: randomUUID() } });
      await tx.order.update({ where: { id: craftJob.orderId }, data: { simpleProduction: true } });
    });
    expect((await lockPieceworkSettlement({ reporterId: worker.id, workDate: day, actor: admin, now: tomorrow() })).payableAmount).toBe('100.00');
    await expect(lockPieceworkSettlement({ reporterId: defectOnly.id, workDate: day, actor: admin, now: tomorrow() })).rejects.toMatchObject({ code: 'NO_REPORTS' });
  });

  it('全天请假且只有代登记不发日薪；锁定后补真实非计件登记，按保底补差额', async () => {
    const worker = await newWorker();
    await fullDayLeave(worker.id);
    const planned = await released('EMBOSS', await newWorker(), worker);
    await completeAtPlan(planned.order.id);
    expect((await getPieceworkSettlementDay({ workDate: day, reporterId: worker.id })).candidates).toEqual([]);
    await expect(lockPieceworkSettlement({ reporterId: worker.id, workDate: day, actor: admin, now: tomorrow() })).rejects.toMatchObject({ code: 'NO_REPORTS' });

    const priced = await released('BUMP', worker, worker, 1000);
    const second = await released('BUMP', await newWorker(), worker);
    const late = await released('BUMP', await newWorker(), worker);
    await completeAtPlan(priced.order.id);
    const receipt = await lockPieceworkSettlement({ reporterId: worker.id, workDate: day, actor: admin, now: tomorrow() });
    const frozen = await db.pieceworkSettlement.findUniqueOrThrow({ where: { id: receipt.id } });
    expect(frozen.adjustmentAmount.toFixed(2)).toBe('0.00');
    expect(frozen.snapshot).toMatchObject({ dailyMinimum: { applies: false, exclusion: 'FULL_DAY_LEAVE_PLANNED_COMPLETION_ONLY' } });
    expect((frozen.snapshot as { dailyMinimum: { excludedProductionJobIds: string[] } }).dailyMinimum.excludedProductionJobIds.sort()).toEqual([planned.craftJob.id, priced.craftJob.id].sort());

    await registerProductionCompletion({ jobId: late.craftJob.id, revision: late.craftJob.revision, quantity: '5000', mode: 'BACKFILL', workDate: day, reason: '请假日实际到岗', confirmedSettledDay: true }, admin);
    expect(frozen.reportAmount.gt(0) && frozen.reportAmount.lt(100)).toBe(true);
    const expected = frozen.reportAmount.minus(100).negated().toFixed(2);
    expect(await db.productionFactReview.findUnique({ where: { jobId: late.craftJob.id } })).toMatchObject({ status: 'WAGES_DUE',
      evidence: { calculation: 'FULL_DAY_LEAVE_FLOOR_INCREMENT', lateCommissionAmount: '0.00', expectedAmount: expected, floorBefore: false, floorAfter: true } });
    // 保底已由上一笔补足，同日再补非计件登记只记产量。
    await registerProductionCompletion({ jobId: second.craftJob.id, revision: second.craftJob.revision, quantity: '5000', mode: 'BACKFILL', workDate: day, reason: '同日第二笔', confirmedSettledDay: true }, admin);
    expect(await db.productionFactReview.findUnique({ where: { jobId: second.craftJob.id } })).toBeNull();
    expect(await db.productionJob.findUniqueOrThrow({ where: { id: second.craftJob.id } })).toMatchObject({ status: 'COMPLETED' });
    expect(await db.pieceworkSettlement.findUniqueOrThrow({ where: { id: receipt.id } })).toEqual(frozen);
  });
});

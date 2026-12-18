import { randomUUID } from 'node:crypto';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '@/lib/db';
import { todayShanghai } from '@/lib/dashboard/shanghai-clock';
import { lockPieceworkSettlement } from '@/lib/salary/piecework-settlement';
import { publishProductionDispatch } from '../dispatch';
import { currentDispatchTargets } from '../dispatch-targets';
import { activateProductionOperationsInTx } from '../operation-materialization-service';
import { registerProductionCompletion } from '../completion-registration';
import { reviewProductionFact } from '../fact-review';
import { correctProductionRegistration } from '../correct-registration';
import { getAdminProductionDetail } from '../admin-production-detail';

vi.mock('server-only', () => ({}));
vi.mock('@/lib/notification/dispatch', () => ({ dispatchNotification: vi.fn() }));

const url = process.env.DATABASE_URL;
const isolated = !!url && url === process.env.E2E_DATABASE_URL && new URL(url).pathname.slice(1) === process.env.E2E_DATABASE_CONFIRM_DATABASE && /_e2e_/.test(new URL(url).pathname);
const pg = isolated ? describe : describe.skip;
const prefix = `history_review_${randomUUID().replaceAll('-', '')}`;
const admin = { id: `${prefix}_admin`, role: 'ADMIN' as const, displayName: '核对管理员', username: `${prefix}_admin` };
const today = todayShanghai();
let worker: { id: string; role: 'WORKER' };

const jobOf = (id: string) => db.productionJob.findUniqueOrThrow({ where: { id } });
const reviewOf = (jobId: string) => db.productionFactReview.findUniqueOrThrow({ where: { jobId } });
const wagesOf = async (orderId: string) => (await db.productionWage.findMany({ where: { job: { orderId } }, orderBy: { job: { workOrderVersion: 'desc' } } })).map(wage => wage.amount?.toFixed(2) ?? null);
const jobsAt = (orderId: string, workOrderVersion: number) => db.productionJob.findMany({ where: { orderId, workOrderVersion }, orderBy: { sourceKey: 'asc' } });

/** 1,000 个的局部烫金工单，已排给当前师傅；可另加一款由专版师傅承接。 */
async function assignedOrder(fullWorkerId?: string) {
  const codes = ['FLAT_FOIL_PARTIAL', ...(fullWorkerId ? ['FLAT_FOIL_SINGLE'] : [])];
  const crafts = await Promise.all(codes.map(code => db.craft.findUniqueOrThrow({ where: { code } })));
  const order = await db.order.create({ data: { orderNo: `HISTORY-${randomUUID()}`, customName: '历史生产核对', submitterId: `${prefix}_sales`, createdById: admin.id, submitterRole: 'SALES', settlementType: 'EXTERNAL_SALES',
    status: 'CONFIRMED', pricingStatus: 'ADMIN_CONFIRMED', pricingConfirmedAt: new Date(), pricingConfirmedById: admin.id, confirmedFee: '100', totalAmount: '100',
    items: { create: crafts.map((craft, index) => ({ name: `验收款${index + 1}`, sequence: index + 1, quantity: 1000, craft: index ? 'FULL' as const : 'PARTIAL' as const,pricingRoute: 'CUSTOM_SINGLE_FLAT_FOIL' as const, productStructure: 'STANDARD_ENVELOPE' as const, foilTechnique: 'FLAT' as const, frontFoilColors: ['亚金'], crafts: [craft.id], paperType: '珠光纸' })) } },
    include: { items: { orderBy: { sequence: 'asc' } } } });
  for (const item of order.items) await db.orderPackagingGroup.create({ data: { orderId: order.id, sequence: item.sequence, mode: 'SINGLE_STYLE', actualBagCount: 1000, lines: { create: { orderItemId: item.id, unitsPerBag: 1 } } } });
  const { targets } = await currentDispatchTargets(db, order.id);
  await publishProductionDispatch({ requestKey: randomUUID(), orders: [{ id: order.id, revision: order.revision, version: order.workOrderVersion, assignments: Object.fromEntries(targets.map(target => [target.key, target.operationType === 'FULL' ? fullWorkerId! : worker.id])) }] }, admin);
  return { orderId: order.id, jobs: await jobsAt(order.id, 1) };
}

/** 改版为每款 1,300 个，返回新版任务。 */
async function reviseTo1300(orderId: string) {
  await db.$transaction(async tx => {
    await tx.orderItem.updateMany({ where: { orderId }, data: { quantity: 1300 } });
    await tx.orderPackagingGroup.updateMany({ where: { orderId }, data: { actualBagCount: 1300 } });
    await tx.order.update({ where: { id: orderId }, data: { workOrderVersion: 2 } });
    await activateProductionOperationsInTx(tx, orderId, admin, undefined, { targetStatus: 'RELEASED', allowVersionRematerialization: true });
  });
  return jobsAt(orderId, 2);
}

async function review(jobId: string, mode: Parameters<typeof reviewProductionFact>[0]['mode'], extra: Partial<Parameters<typeof reviewProductionFact>[0]> = {}) {
  const row = await db.productionFactReview.findUnique({ where: { jobId } });
  return reviewProductionFact({ jobId, jobRevision: (await jobOf(jobId)).revision, reviewRevision: row?.revision ?? -1, mode, reason: '核对原始生产记录',
    ...(mode === 'UNPRODUCED' ? { notActuallyProduced: true } : {}), ...extra }, admin);
}
async function register(jobId: string, mode: Parameters<typeof registerProductionCompletion>[0]['mode'], quantity: string, extra: Partial<Parameters<typeof registerProductionCompletion>[0]> = {}) {
  const row = await db.productionFactReview.findUnique({ where: { jobId } });
  return registerProductionCompletion({ jobId, revision: (await jobOf(jobId)).revision, quantity, mode, reason: '核对原始生产记录',
    ...(mode === 'RECOVER' ? { reviewRevision: row?.revision } : {}), ...(['RECOVER', 'BACKFILL'].includes(mode) ? { workDate: today } : {}), ...extra }, mode === 'COMPLETE' ? worker : admin);
}

pg.sequential('历史生产核对 · isolated PostgreSQL', { timeout: 60_000 }, () => {
  beforeAll(async () => {
    await db.user.create({ data: { ...admin, password: 'not-a-login-hash' } });
    await db.user.create({ data: { id: `${prefix}_sales`, username: `${prefix}_sales`, displayName: '验收销售', role: 'SALES', password: 'not-a-login-hash' } });
  });
  beforeEach(async () => {
    const id = `${prefix}_${randomUUID()}`;
    await db.user.create({ data: { id, username: id, password: 'not-a-login-hash', displayName: '生产师傅', role: 'WORKER', workerType: 'MACHINE', machineType: 'HAND_PRESS', employmentType: 'FULL_TIME' } });
    worker = { id, role: 'WORKER' };
  });

  describe('新版有待审数量申请', () => {
    async function requestedSuccessor() {
      const { orderId, jobs: [old] } = await assignedOrder();
      await review(old.id, 'UNPRODUCED');
      const [next] = await reviseTo1300(orderId);
      await register(next.id, 'COMPLETE', '1270');
      return { orderId, old, next };
    }
    /** 旧版本已保存的数据：核对与数量申请同时未决。 */
    async function deadlocked() {
      const facts = await requestedSuccessor();
      await db.productionFactReview.update({ where: { jobId: facts.old.id }, data: { status: 'OPEN', resolvedById: null, resolvedAt: null, revision: { increment: 1 } } });
      await expect(register(facts.old.id, 'RECOVER', '990')).rejects.toMatchObject({ name: 'ProductionConflictError' });
      return facts;
    }

    it('不能开启同款历史核对，先核定申请后可以继续核对旧产量', async () => {
      const { orderId, old, next } = await requestedSuccessor();
      await expect(review(old.id, 'OPEN')).rejects.toThrow('请先核定工单 v2 中生产师傅的局部烫金数量申请');
      expect((await reviewOf(old.id)).status).toBe('UNPRODUCED');
      await register(next.id, 'APPROVE', '1270');
      await review(old.id, 'OPEN');
      await register(old.id, 'RECOVER', '990', { confirmedAdditionalProduction: true });
      expect(await wagesOf(orderId)).toEqual(['254.00', '198.00']);
      expect((await db.order.findUniqueOrThrow({ where: { id: orderId } })).status).toBe('PACKING');
    });

    it('已同时未决时可以核定新版申请，旧产量再确认已包含', async () => {
      const { orderId, old, next } = await deadlocked();
      await register(next.id, 'APPROVE', '1270');
      expect(await jobOf(next.id)).toMatchObject({ status: 'COMPLETED' });
      expect((await db.order.findUniqueOrThrow({ where: { id: orderId } })).status).toBe('RELEASED');
      await review(old.id, 'INCLUDED_LATER', { relatedJobId: next.id, quantity: '990', workDate: today, confirmedIncluded: true });
      expect((await reviewOf(old.id)).status).toBe('RESOLVED');
      expect(await wagesOf(orderId)).toEqual(['254.00']);
      expect((await db.order.findUniqueOrThrow({ where: { id: orderId } })).status).toBe('PACKING');
    });

    it('已同时未决时可以驳回新版申请，恢复旧产量后新版只剩 310 个', async () => {
      const { orderId, old, next } = await deadlocked();
      await register(next.id, 'REJECT', '1270', { notActuallyProduced: true });
      expect(await jobOf(next.id)).toMatchObject({ status: 'PENDING', requestedQty: null });
      await register(old.id, 'RECOVER', '990');
      const corrected = await jobOf(next.id);
      expect([corrected.plannedQty.toString(), corrected.manualPricing]).toEqual(['310', true]);
      expect(await wagesOf(orderId)).toEqual(['198.00']);
    });

    it('历史核对未决时，数据库仍拒绝新版直接登记完成或新提申请', async () => {
      const { orderId, jobs: [old] } = await assignedOrder();
      await review(old.id, 'UNPRODUCED');
      const [next] = await reviseTo1300(orderId);
      await review(old.id, 'OPEN');
      await expect(register(next.id, 'COMPLETE', '1270')).rejects.toThrow('请先核对工单 v1');
      const workDate = new Date(`${today}T00:00:00Z`);
      for (const data of [{ status: 'REQUESTED' as const, requestedQty: '1270' }, { status: 'COMPLETED' as const, completedQty: '1300', completedAt: new Date() }]) {
        await expect(db.productionJob.update({ where: { id: next.id }, data: { ...data, workDate, revision: { increment: 1 } } })).rejects.toThrow('Resolve historical production facts');
      }
    });
  });

  describe('后续登记的原日工资已结算，只有待补工资', () => {
    async function lateSuccessor() {
      const { jobs: [earlier] } = await assignedOrder();
      await register(earlier.id, 'COMPLETE', '1000');
      const { orderId, jobs: [old] } = await assignedOrder();
      await review(old.id, 'UNPRODUCED');
      const [next] = await reviseTo1300(orderId);
      const settlement = await lockPieceworkSettlement({ reporterId: worker.id, workDate: today, actor: admin, now: new Date(Date.now() + 86_400_000) });
      await register(next.id, 'BACKFILL', '1300', { confirmedSettledDay: true });
      expect((await reviewOf(next.id)).status).toBe('WAGES_DUE');
      await review(old.id, 'OPEN');
      return { orderId, old, next, settlementId: settlement.id };
    }
    const include = (oldId: string, relatedJobId: string) => review(oldId, 'INCLUDED_LATER', { relatedJobId, quantity: '990', workDate: today, confirmedIncluded: true });

    it.each(['WAGES_DUE', 'DISMISSED'] as const)('待补工资为 %s 时可以确认旧产量已包含，工资义务和原结算不变', async status => {
      const { orderId, old, next, settlementId } = await lateSuccessor();
      if (status === 'DISMISSED') await review(next.id, 'DISMISS_WAGE');
      const settlement = await db.pieceworkSettlement.findUniqueOrThrow({ where: { id: settlementId } });
      const obligation = await reviewOf(next.id);
      expect(obligation.status).toBe(status);
      await include(old.id, next.id);
      expect(await reviewOf(old.id)).toMatchObject({ status: 'RESOLVED', evidence: { resolution: 'INCLUDED_LATER', relatedJobId: next.id, quantity: '990' } });
      expect(await reviewOf(next.id)).toEqual(obligation);
      expect(await db.pieceworkSettlement.findUniqueOrThrow({ where: { id: settlementId } })).toEqual(settlement);
      expect(await wagesOf(orderId)).toEqual([]);
      expect((await db.order.findUniqueOrThrow({ where: { id: orderId } })).status).toBe('PACKING');
    });

    it('待补证据与原结算单不一致时保留核对', async () => {
      const { old, next } = await lateSuccessor();
      const obligation = await reviewOf(next.id);
      await db.productionFactReview.update({ where: { id: obligation.id }, data: { evidence: { ...(obligation.evidence as object), settlementId: 'another-settlement' }, revision: { increment: 1 } } });
      await expect(include(old.id, next.id)).rejects.toThrow('后续记录缺少原师傅原日工资义务');
      expect((await reviewOf(old.id)).status).toBe('OPEN');
    });
  });

  describe('后续登记已包含旧产量', () => {
    const correct = async (jobId: string) => correctProductionRegistration({ jobId, revision: (await jobOf(jobId)).revision, requestKey: randomUUID(), reason: '误登记，未实际生产', notActuallyProduced: true }, admin);
    async function completedSuccessor() {
      const { orderId, jobs: [old] } = await assignedOrder();
      await review(old.id, 'UNPRODUCED');
      const [next] = await reviseTo1300(orderId);
      await register(next.id, 'COMPLETE', '1300');
      await review(old.id, 'OPEN');
      return { orderId, old, next };
    }

    it('不能更正为没有实际生产，产量、工资和核对结论都保留', async () => {
      const { orderId, old, next } = await completedSuccessor();
      await review(old.id, 'INCLUDED_LATER', { relatedJobId: next.id, quantity: '990', workDate: today, confirmedIncluded: true });
      await expect(correct(next.id)).rejects.toThrow('本次登记已包含工单 v1 核实的旧产量 990 个');
      expect(await jobOf(next.id)).toMatchObject({ status: 'COMPLETED', revision: next.revision + 1 });
      expect(await wagesOf(orderId)).toEqual(['260.00']);
      expect(await db.productionWageEntry.count({ where: { wage: { jobId: next.id } } })).toBe(1);
      expect((await reviewOf(old.id)).status).toBe('RESOLVED');
      expect((await getAdminProductionDetail(orderId, admin)).jobs.find(job => job.id === next.id)?.includedHistory).toEqual([{ version: 1, quantity: '990' }]);
    });

    it('数据库拒绝绕过应用撤销已包含旧产量的完成登记', async () => {
      const { orderId, old, next } = await completedSuccessor();
      await review(old.id, 'INCLUDED_LATER', { relatedJobId: next.id, quantity: '990', workDate: today, confirmedIncluded: true });
      const { revision } = await jobOf(next.id);
      const wage = await db.productionWage.findFirstOrThrow({ where: { jobId: next.id } });
      await expect(db.$transaction(async tx => {
        await tx.productionWage.update({ where: { id: wage.id }, data: { amount: '0', revision: { increment: 1 } } });
        await tx.productionWageEntry.create({ data: { wageId: wage.id, amount: '-260', actorId: admin.id, reason: '直接冲回', requestKey: randomUUID(), snapshot: {} } });
        await tx.orderLog.create({ data: { orderId, operatorId: admin.id, action: 'PRODUCTION_ERROR_CORRECTED', changedFields: { jobId: next.id, correctionRevision: revision + 1 } } });
        await tx.productionJob.update({ where: { id: next.id }, data: { status: 'PENDING', completedQty: null, completedAt: null, workDate: null, revision: { increment: 1 } } });
      })).rejects.toThrow('includes verified historical output');
    });

    it('旧产量核实为没有生产、没有包含关系时仍可更正误登记', async () => {
      const { orderId, old, next } = await completedSuccessor();
      await review(old.id, 'UNPRODUCED');
      await correct(next.id);
      expect(await jobOf(next.id)).toMatchObject({ status: 'PENDING', completedQty: null });
      expect(await wagesOf(orderId)).toEqual(['0.00']);
    });
  });

  describe('恢复产量的待补工资与另一款核对的处理顺序', () => {
    /** 两款改版后均未生产，原日已结算；甲款恢复 990 个形成待补工资，乙款仍待核对。 */
    async function recoveredWithOpenSibling(quantity = '990') {
      const fullWorkerId = `${prefix}_${randomUUID()}`;
      await db.user.create({ data: { id: fullWorkerId, username: fullWorkerId, password: 'not-a-login-hash', displayName: '专版师傅', role: 'WORKER', workerType: 'MACHINE', machineType: 'WINDMILL', employmentType: 'FULL_TIME' } });
      const { orderId, jobs } = await assignedOrder(fullWorkerId);
      const first = jobs.find(job => job.workerId === worker.id)!; const second = jobs.find(job => job.workerId === fullWorkerId)!;
      const { jobs: [earlier] } = await assignedOrder();
      await register(earlier.id, 'COMPLETE', '1000');
      for (const job of [first, second]) await review(job.id, 'UNPRODUCED');
      const next = await reviseTo1300(orderId);
      await lockPieceworkSettlement({ reporterId: worker.id, workDate: today, actor: admin, now: new Date(Date.now() + 86_400_000) });
      for (const job of next) await review(job.id, 'UNPRODUCED');
      for (const job of [first, second]) await review(job.id, 'OPEN');
      await register(first.id, 'RECOVER', quantity, { confirmedSettledDay: true });
      expect((await reviewOf(first.id)).status).toBe('WAGES_DUE');
      const successor = (source: typeof first) => next.find(job => job.sourceKey === source.sourceKey)!.id;
      return { orderId, first, second, firstNext: successor(first), secondNext: successor(second) };
    }
    const plan = async (id: string) => { const job = await jobOf(id); return [job.plannedQty.toString(), job.manualPricing]; };

    it('旧产量已满足新版数量时，先关闭待补工资也不再安排该款生产', async () => {
      const { first, second, firstNext } = await recoveredWithOpenSibling('1300');
      await review(first.id, 'DISMISS_WAGE');
      await review(second.id, 'UNPRODUCED');
      const next = await jobOf(firstNext);
      expect([next.plannedQty.toString(), next.status]).toEqual(['0', 'CARRIED']);
      expect((await db.productionOperation.findUniqueOrThrow({ where: { id: next.operationId! } })).status).toBe('COMPLETED');
    });

    it.each(['先核对乙款', '先关闭待补工资', '旧数据已把标志存入原证据'] as const)('%s时新版余量一致', async order => {
      const { first, second, firstNext, secondNext } = await recoveredWithOpenSibling();
      if (order !== '先核对乙款') {
        await review(first.id, 'DISMISS_WAGE');
        expect(await plan(firstNext)).toEqual(['1300', false]);
      }
      if (order === '旧数据已把标志存入原证据') {
        const stored = await reviewOf(first.id);
        const evidence = { ...(stored.evidence as Record<string, object>) };
        delete evidence.projectionPending;
        await db.productionFactReview.update({ where: { id: stored.id }, data: { evidence, revision: { increment: 1 } } });
      }
      await review(second.id, 'UNPRODUCED');
      expect(await plan(firstNext)).toEqual(['310', true]);
      expect(await plan(secondNext)).toEqual(['1300', false]);
      if (order === '先核对乙款') await review(first.id, 'DISMISS_WAGE');
      expect(await plan(firstNext)).toEqual(['310', true]);
      const closed = await reviewOf(first.id);
      expect(closed).toMatchObject({ status: 'DISMISSED', evidence: { projectionPending: false, originalEvidence: { completedQty: '990' } } });

      await register(firstNext, 'BACKFILL', '310', { confirmedSettledDay: true });
      expect((await reviewOf(firstNext)).evidence).toMatchObject({ mode: 'MANUAL_REVISION', lateCommissionAmount: null });
    });

    /** 旧版本已核对完的数据：甲款标志只在原证据中，新版余量没有扣减。 */
    async function closedWithoutProjection() {
      const facts = await recoveredWithOpenSibling();
      await review(facts.first.id, 'DISMISS_WAGE');
      const { id, evidence } = await reviewOf(facts.first.id);
      const legacy = { ...(evidence as Record<string, object>) };
      delete legacy.projectionPending;
      const store = (value: object) => db.productionFactReview.update({ where: { id }, data: { evidence: value, revision: { increment: 1 } } });
      await store({ ...legacy, projectionPending: false });
      await review(facts.second.id, 'UNPRODUCED');
      await store(legacy);
      expect(await plan(facts.firstNext)).toEqual(['1300', false]);
      return facts;
    }
    const factsOf = async (jobId: string) => ({ job: await jobOf(jobId), review: await reviewOf(jobId), wages: await db.productionWage.findMany({ where: { jobId } }) });

    it.each(['确认已包含', '核定额外生产', '核实未生产'] as const)('旧数据的甲款新版已登记完成，乙款重新核对后仍可%s', async resolution => {
      const { first, second, firstNext, secondNext, orderId } = await closedWithoutProjection();
      await register(firstNext, 'BACKFILL', '1300', { confirmedSettledDay: true });
      await register(secondNext, 'BACKFILL', '1300');
      await review(second.id, 'OPEN');
      const before = [await factsOf(first.id), await factsOf(firstNext)];
      if (resolution === '确认已包含') await review(second.id, 'INCLUDED_LATER', { relatedJobId: secondNext, quantity: '990', workDate: today, confirmedIncluded: true });
      else if (resolution === '核定额外生产') await register(second.id, 'RECOVER', '990', { confirmedAdditionalProduction: true });
      else await review(second.id, 'UNPRODUCED');
      expect((await reviewOf(second.id)).status).toBe(resolution === '核实未生产' ? 'UNPRODUCED' : 'RESOLVED');
      expect([await factsOf(first.id), await factsOf(firstNext)]).toEqual(before);
      expect(await db.orderLog.count({ where: { orderId, action: 'PRODUCTION_RECOVERY_RECONCILED' } })).toBe(0);
      expect((await db.order.findUniqueOrThrow({ where: { id: orderId } })).status).toBe('PACKING');
    });

    it('旧数据的甲款新版仍待生产时，乙款新版据证恢复登记不受影响，甲款余量同时扣减', async () => {
      const { firstNext, secondNext } = await closedWithoutProjection();
      await review(secondNext, 'OPEN');
      await register(secondNext, 'RECOVER', '1300');
      expect(await jobOf(secondNext)).toMatchObject({ status: 'COMPLETED' });
      expect(await plan(firstNext)).toEqual(['310', true]);
    });
  });
});

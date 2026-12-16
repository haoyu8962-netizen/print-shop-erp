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

/** 每款 1,000 个的局部烫金工单，已排给当前师傅。 */
async function assignedOrder(itemCount = 1) {
  const craft = await db.craft.findUniqueOrThrow({ where: { code: 'FLAT_FOIL_PARTIAL' } });
  const order = await db.order.create({ data: { orderNo: `HISTORY-${randomUUID()}`, customName: '历史生产核对', submitterId: `${prefix}_sales`, createdById: admin.id, submitterRole: 'SALES', settlementType: 'EXTERNAL_SALES',
    status: 'CONFIRMED', pricingStatus: 'ADMIN_CONFIRMED', pricingConfirmedAt: new Date(), pricingConfirmedById: admin.id, confirmedFee: '100', totalAmount: '100',
    items: { create: Array.from({ length: itemCount }, (_, index) => ({ name: `验收款${index + 1}`, sequence: index + 1, quantity: 1000, craft: 'PARTIAL' as const, pricingRoute: 'CUSTOM_SINGLE_FLAT_FOIL' as const, productStructure: 'STANDARD_ENVELOPE' as const, foilTechnique: 'FLAT' as const, frontFoilColors: ['亚金'], crafts: [craft.id], paperType: '珠光纸' })) } },
    include: { items: { orderBy: { sequence: 'asc' } } } });
  for (const item of order.items) await db.orderPackagingGroup.create({ data: { orderId: order.id, sequence: item.sequence, mode: 'SINGLE_STYLE', actualBagCount: 1000, lines: { create: { orderItemId: item.id, unitsPerBag: 1 } } } });
  const { targets } = await currentDispatchTargets(db, order.id);
  await publishProductionDispatch({ requestKey: randomUUID(), orders: [{ id: order.id, revision: order.revision, version: order.workOrderVersion, assignments: Object.fromEntries(targets.map(target => [target.key, worker.id])) }] }, admin);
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
});

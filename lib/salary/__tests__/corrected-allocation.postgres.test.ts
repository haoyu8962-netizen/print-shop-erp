import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { db } from '@/lib/db';
import { todayShanghai } from '@/lib/dashboard/shanghai-clock';
import { publishProductionDispatch } from '@/lib/production/dispatch';
import { currentDispatchTargets } from '@/lib/production/dispatch-targets';
import { registerProductionCompletion } from '@/lib/production/completion-registration';
import { correctProductionRegistration } from '@/lib/production/correct-registration';
import { reviewProductionFact } from '@/lib/production/fact-review';
import { allocateProductionWages } from '../production-wages';
import { lockPieceworkSettlement } from '../piecework-settlement';

vi.mock('server-only', () => ({}));
vi.mock('@/lib/notification/dispatch', () => ({ dispatchNotification: vi.fn() }));

const url = process.env.DATABASE_URL;
const isolated = !!url && url === process.env.E2E_DATABASE_URL && new URL(url).pathname.slice(1) === process.env.E2E_DATABASE_CONFIRM_DATABASE && /_e2e_/.test(new URL(url).pathname);
const pg = isolated ? describe : describe.skip;
const prefix = `corrected_wage_${randomUUID().replaceAll('-', '')}`;
const admin = { id: `${prefix}_admin`, role: 'ADMIN' as const, displayName: '提成管理员', username: `${prefix}_admin` };
type Worker = { id: string; role: 'WORKER' };

async function newWorker(): Promise<Worker> {
  const id = `${prefix}_${randomUUID()}`;
  await db.user.create({ data: { id, username: id, password: 'not-a-login-hash', displayName: '生产师傅', role: 'WORKER', workerType: 'MACHINE', machineType: 'HAND_PRESS', employmentType: 'FULL_TIME' } });
  return { id, role: 'WORKER' };
}

async function assign(orderId: string, worker: Worker) {
  const order = await db.order.findUniqueOrThrow({ where: { id: orderId } });
  const { targets } = await currentDispatchTargets(db, orderId);
  await publishProductionDispatch({ requestKey: randomUUID(), orders: [{ id: orderId, revision: order.revision, version: order.workOrderVersion,
    assignments: Object.fromEntries(targets.map(target => [target.key, worker.id])) }] }, admin);
  return db.productionJob.findFirstOrThrow({ where: { orderId, status: 'PENDING' } });
}

async function assignedOrder(worker: Worker) {
  const craft = await db.craft.findUniqueOrThrow({ where: { code: 'FLAT_FOIL_PARTIAL' } });
  const order = await db.order.create({ data: { orderNo: `CORRECTED-${randomUUID()}`, customName: '更正后改提成', submitterId: `${prefix}_sales`, createdById: admin.id, submitterRole: 'SALES', settlementType: 'EXTERNAL_SALES',
    status: 'CONFIRMED', pricingStatus: 'ADMIN_CONFIRMED', pricingConfirmedAt: new Date(), pricingConfirmedById: admin.id, confirmedFee: '100', totalAmount: '100',
    items: { create: { name: '验收款', sequence: 1, quantity: 1000, craft: 'PARTIAL', pricingRoute: 'CUSTOM_SINGLE_FLAT_FOIL', productStructure: 'STANDARD_ENVELOPE', foilTechnique: 'FLAT', frontFoilColors: ['亚金'], crafts: [craft.id], paperType: '珠光纸' } } }, include: { items: true } });
  await db.orderPackagingGroup.create({ data: { orderId: order.id, sequence: 1, mode: 'SINGLE_STYLE', actualBagCount: 1000, lines: { create: { orderItemId: order.items[0].id, unitsPerBag: 1 } } } });
  return assign(order.id, worker);
}

async function complete(jobId: string, worker: Worker) {
  const job = await db.productionJob.findUniqueOrThrow({ where: { id: jobId } });
  await registerProductionCompletion({ jobId, revision: job.revision, quantity: '1000', mode: 'COMPLETE', reason: '' }, worker);
}
async function correct(jobId: string) {
  const job = await db.productionJob.findUniqueOrThrow({ where: { id: jobId } });
  await correctProductionRegistration({ jobId, revision: job.revision, requestKey: randomUUID(), reason: '误登记，未实际生产', notActuallyProduced: true }, admin);
}
const wageOf = (jobId: string, worker: Worker) => db.productionWage.findFirst({ where: { jobId, workerId: worker.id } });
async function row(jobId: string, worker: Worker, amount: string, extra: { rejoined?: true } = {}) {
  return { workerId: worker.id, amount, expectedRevision: (await wageOf(jobId, worker))?.revision ?? -1, ...extra };
}
const allocate = (jobId: string, allocations: Awaited<ReturnType<typeof row>>[], requestKey: string = randomUUID()) =>
  allocateProductionWages({ jobId, requestKey, reason: '核对本次提成', allocations }, admin);
const lock = (worker: Worker) => lockPieceworkSettlement({ reporterId: worker.id, workDate: todayShanghai(), actor: admin, now: new Date(Date.now() + 86400000) });

/** 负责人与协作者误登记后整单撤销，再由负责人独自重新登记。 */
async function ownerRegisteredAgain() {
  const owner = await newWorker(); const helper = await newWorker();
  const job = await assignedOrder(owner);
  await complete(job.id, owner);
  await allocate(job.id, [await row(job.id, owner, '180'), await row(job.id, helper, '20')]);
  await correct(job.id);
  await complete(job.id, owner);
  return { owner, helper, jobId: job.id };
}

pg.sequential('更正后核定提成 · isolated PostgreSQL', { timeout: 30_000 }, () => {
  beforeAll(async () => {
    await db.user.create({ data: { ...admin, password: 'not-a-login-hash' } });
    await db.user.create({ data: { id: `${prefix}_sales`, username: `${prefix}_sales`, displayName: '验收销售', role: 'SALES', password: 'not-a-login-hash' } });
  });

  it('协作者更正后未再参加：只提交负责人即可核定，协作者不得保底', async () => {
    const { owner, helper, jobId } = await ownerRegisteredAgain();
    const before = await wageOf(jobId, helper);
    await allocate(jobId, [await row(jobId, owner, '190')]);
    expect((await wageOf(jobId, owner))!.amount!.toFixed(2)).toBe('190.00');
    expect(await wageOf(jobId, helper)).toEqual(before);
    await expect(lock(helper)).rejects.toMatchObject({ code: 'NO_REPORTS' });
    expect((await lock(owner)).payableAmount).toBe('190.00');
  });

  it('甲更正后改派乙：只提交乙即可核定，甲提交 0 元也不恢复保底', async () => {
    const first = await newWorker(); const second = await newWorker();
    const original = await assignedOrder(first);
    await complete(original.id, first);
    await correct(original.id);
    const pending = await db.productionJob.findUniqueOrThrow({ where: { id: original.id } });
    await reviewProductionFact({ jobId: pending.id, jobRevision: pending.revision, reviewRevision: -1, mode: 'UNPRODUCED', reason: '原师傅确认没有生产', notActuallyProduced: true }, admin);
    const job = await assign(original.orderId, second);
    await complete(job.id, second);
    await allocate(job.id, [await row(job.id, second, '205')]);
    await expect(lock(first)).rejects.toMatchObject({ code: 'NO_REPORTS' });
    await allocate(job.id, [await row(job.id, first, '0'), await row(job.id, second, '206')]);
    await expect(lock(first)).rejects.toMatchObject({ code: 'NO_REPORTS' });
    expect((await lock(second)).payableAmount).toBe('206.00');
  });

  it('未确认重新参加时不能给已撤销人员登记提成，整单不变', async () => {
    const { owner, helper, jobId } = await ownerRegisteredAgain();
    const before = await db.productionWage.findMany({ where: { jobId }, orderBy: { id: 'asc' } });
    await expect(allocate(jobId, [await row(jobId, owner, '180'), await row(jobId, helper, '20')])).rejects.toThrow('重新参加');
    expect(await db.productionWage.findMany({ where: { jobId }, orderBy: { id: 'asc' } })).toEqual(before);
    await expect(lock(helper)).rejects.toMatchObject({ code: 'NO_REPORTS' });
  });

  it.each([['0', '100.00'], ['20', '100.00'], ['120', '120.00']])('确认重新参加并核定 %s 元后恢复发薪依据，原更正保留在记录中', async (amount, payable) => {
    const { owner, helper, jobId } = await ownerRegisteredAgain();
    const requestKey = randomUUID();
    const allocations = [await row(jobId, owner, '180'), await row(jobId, helper, amount, { rejoined: true })];
    await allocate(jobId, allocations, requestKey);
    await allocate(jobId, allocations, requestKey);
    const wage = (await wageOf(jobId, helper))!;
    expect(wage.snapshot).not.toHaveProperty('correction');
    expect(wage.snapshot).toMatchObject({ rejoined: { actorId: admin.id, previousCorrection: { notActuallyProduced: true } } });
    expect(await db.productionWageEntry.count({ where: { wageId: wage.id } })).toBe(3);
    expect((await lock(helper)).payableAmount).toBe(payable);
  });

  it('已撤销人员该日工资已结算：重新参加只记增加部分，0 元不登记，原结算不变', async () => {
    const { owner, helper, jobId } = await ownerRegisteredAgain();
    await db.attendance.create({ data: { workerId: helper.id, date: new Date(`${todayShanghai()}T00:00:00Z`), workUnits: 1, roleSnapshot: 'WORKER', workerTypeSnapshot: 'MACHINE', identitySnapshotVerified: true, createdById: admin.id } });
    const receipt = await lock(helper);
    const frozen = await db.pieceworkSettlement.findUniqueOrThrow({ where: { id: receipt.id } });
    const helperRow = async (amount: string, extra: { rejoined?: true } = {}) => ({ ...await row(jobId, helper, amount, extra), expectedSettledAmount: '0.00' });
    await allocate(jobId, [await row(jobId, owner, '181')]);
    await expect(allocate(jobId, [await row(jobId, owner, '180'), await helperRow('120')])).rejects.toThrow('重新参加');
    await expect(allocate(jobId, [await row(jobId, owner, '180'), await helperRow('0', { rejoined: true })])).rejects.toThrow('增加的提成');
    await allocate(jobId, [await row(jobId, owner, '180'), await helperRow('120', { rejoined: true })]);
    expect(await db.productionWageSupplement.findMany({ where: { jobId } })).toMatchObject([{ workerId: helper.id, status: 'DUE' }]);
    expect((await db.productionWageSupplement.findFirstOrThrow({ where: { jobId } })).expectedAmount!.toFixed(2)).toBe('20.00');
    expect(await db.pieceworkSettlement.findUniqueOrThrow({ where: { id: receipt.id } })).toEqual(frozen);
    await expect(allocate(jobId, [await row(jobId, owner, '182')])).rejects.toThrow('全部已登记参与人');
  });

  it('没有更正记录的人员不能声明重新参加', async () => {
    const { owner, jobId } = await ownerRegisteredAgain();
    await expect(allocate(jobId, [await row(jobId, owner, '180'), await row(jobId, await newWorker(), '20', { rejoined: true })])).rejects.toThrow('刷新');
  });

  it('从未标记未实际生产的 0 元协作者仍须提交，并照发保底', async () => {
    const owner = await newWorker(); const helper = await newWorker();
    const job = await assignedOrder(owner);
    await complete(job.id, owner);
    await allocate(job.id, [await row(job.id, owner, '180'), await row(job.id, helper, '0')]);
    await expect(allocate(job.id, [await row(job.id, owner, '181')])).rejects.toThrow('全部已登记参与人');
    expect((await lock(helper)).payableAmount).toBe('100.00');
  });
});

import { randomUUID } from 'node:crypto';
import type { Prisma } from '@/generated/prisma/client';
import { db } from '@/lib/db';
import { createOrderChangeRequest, previewOrderChangeRequestPricing, reviewOrderChangeRequest } from '@/lib/order/change-request';
import { correctProductionRegistration } from '../../correct-registration';
import { publishProductionDispatch } from '../../dispatch';
import { currentDispatchTargets } from '../../dispatch-targets';
import { registerProductionCompletion } from '../../completion-registration';

const url = process.env.DATABASE_URL;
export const isolatedDatabase = !!url && url === process.env.E2E_DATABASE_URL && new URL(url).pathname.slice(1) === process.env.E2E_DATABASE_CONFIRM_DATABASE && /_e2e_/.test(new URL(url).pathname);

type Worker = { id: string; role: 'WORKER' };
type Completion = Parameters<typeof registerProductionCompletion>[0];
type PriceRule = Pick<Prisma.PieceworkPriceRuleCreateManyInput, 'operationType' | 'unit' | 'amount' | 'smallOrderAmount' | 'setupAmount'>;

/** 隔离库中的单人生产数据：师傅有自己的工价，可以按过去的日期登记。 */
export function assignedProduction(name: string) {
  const prefix = `${name}_${randomUUID().replaceAll('-', '')}`;
  const admin = { id: `${prefix}_admin`, role: 'ADMIN' as const, displayName: '验收管理员', username: `${prefix}_admin` };
  const sales = { id: `${prefix}_sales`, role: 'SALES' as const };
  const jobOf = (id: string) => db.productionJob.findUniqueOrThrow({ where: { id } });

  async function createAccounts() {
    await db.user.create({ data: { ...admin, password: 'not-a-login-hash' } });
    await db.user.create({ data: { id: sales.id, username: sales.id, displayName: '验收销售', role: 'SALES', password: 'not-a-login-hash' } });
  }

  /** partialRate 改写这位师傅的局部烫金工价，省略时沿用统一工价。 */
  async function newWorker(displayName = '生产师傅', partialRate: Partial<Pick<PriceRule, 'amount' | 'smallOrderAmount' | 'setupAmount'>> = {}): Promise<Worker> {
    const id = `worker-${randomUUID()}`;
    await db.user.create({ data: { id, username: id, password: 'not-a-login-hash', displayName, role: 'WORKER', workerType: 'MACHINE', machineType: 'HAND_PRESS', employmentType: 'FULL_TIME' } });
    await publishPersonalRates(id, rules => rules.filter(rule => rule.operationType === 'PARTIAL').map(rule => ({ ...rule, ...partialRate })));
    return { id, role: 'WORKER' };
  }
  /** 打包师傅：入袋每袋 0.10 元，装盒每盒 0.50 元。 */
  async function newPacker(displayName = '打包师傅'): Promise<Worker> {
    const id = `packer-${randomUUID()}`;
    await db.user.create({ data: { id, username: id, password: 'not-a-login-hash', displayName, role: 'WORKER', workerType: 'PACKER', employmentType: 'FULL_TIME' } });
    const packing = { operationType: 'PACKING' as const, smallOrderAmount: null, setupAmount: null };
    await publishPersonalRates(id, () => [{ ...packing, unit: 'PER_BAG', amount: '0.1' }, { ...packing, unit: 'PER_BOX', amount: '0.5' }]);
    return { id, role: 'WORKER' };
  }

  async function publishPersonalRates(workerId: string, choose: (rules: PriceRule[]) => PriceRule[]) {
    await db.$transaction(async tx => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('print-shop-erp:piecework-price-book:publish'))`;
      const template = await tx.pieceworkPriceBook.findFirstOrThrow({ where: { workerId: null, status: 'PUBLISHED' }, include: { rules: true } });
      const latest = await tx.pieceworkPriceBook.aggregate({ _max: { version: true } });
      const book = await tx.pieceworkPriceBook.create({ data: { workerId, version: latest._max.version! + 1, sourceName: '隔离测试的过去日期个人工价',
        rules: { create: choose(template.rules).map(rule => ({ operationType: rule.operationType, unit: rule.unit, amount: rule.amount, smallOrderAmount: rule.smallOrderAmount, setupAmount: rule.setupAmount })) } } });
      const effectiveFrom = new Date('2026-10-01T00:00:00+08:00');
      await tx.pieceworkPriceBook.update({ where: { id: book.id }, data: { status: 'PUBLISHED', effectiveFrom, publishedAt: effectiveFrom, publishedById: admin.id,
        sourceSha256: template.sourceSha256, manifestSha256: template.manifestSha256, ruleSetSha256: template.ruleSetSha256, publishNote: '仅用于隔离测试' } });
    });
  }

  /** 各派一名师傅，首款单色提成 200 元，次款双色，最多两款。生产明细的下发时间改为指定日期。 */
  async function releasedOrder(workers: Worker[], releasedDay: string) {
    const { orderId, jobs } = await releasedStyles(workers.map((worker, index) => ({ worker, foilColors: ['亚金', '红金'].slice(0, index + 1) })), releasedDay);
    return { orderId, jobs: workers.map(worker => jobs.find(row => row.workerId === worker.id)!) };
  }

  /** 每款 1,000 个局部烫金；过版次数相同的款式合成一个任务，派给其中第一款的师傅。 */
  async function releasedStyles(styles: Array<{ worker: Worker; foilColors: string[] }>, releasedDay: string) {
    const order = await confirmedOrder(styles.map(style => style.foilColors));
    const { targets } = await currentDispatchTargets(db, order.id);
    const ownerOf = (itemIds: string[]) => styles[order.items.findIndex(item => itemIds.includes(item.id))].worker.id;
    await publishProductionDispatch({ requestKey: randomUUID(), orders: [{ id: order.id, revision: order.revision, version: order.workOrderVersion, assignments: Object.fromEntries(targets.map(target => [target.key, ownerOf(target.itemIds)])) }] }, admin);
    await db.productionOperation.updateMany({ where: { orderId: order.id }, data: { createdAt: new Date(`${releasedDay}T09:00:00+08:00`) } });
    return { orderId: order.id, itemIds: order.items.map(item => item.id), jobs: await db.productionJob.findMany({ where: { orderId: order.id }, orderBy: { createdAt: 'asc' } }) };
  }

  /** 已确认、尚未排单的工单，每款 1,000 个局部烫金。 */
  async function confirmedOrder(foilColors: string[][]) {
    const craft = await db.craft.findUniqueOrThrow({ where: { code: 'FLAT_FOIL_PARTIAL' } });
    const order = await db.order.create({ data: { orderNo: `${name}-${randomUUID()}`, customName: '单人生产验收', submitterId: sales.id, createdById: admin.id, submitterRole: 'SALES', settlementType: 'EXTERNAL_SALES',
      status: 'CONFIRMED', pricingStatus: 'ADMIN_CONFIRMED', pricingConfirmedAt: new Date(), pricingConfirmedById: admin.id, confirmedFee: '100', totalAmount: '100',
      items: { create: foilColors.map((colors, index) => ({ name: `验收款${index + 1}`, sequence: index + 1, fig: index + 1, quantity: 1000, craft: 'PARTIAL' as const, pricingRoute: 'CUSTOM_SINGLE_FLAT_FOIL' as const,
        productStructure: 'STANDARD_ENVELOPE' as const, foilTechnique: 'FLAT' as const, frontFoilColors: colors, crafts: [craft.id], paperType: '珠光纸' })) } }, include: { items: { orderBy: { sequence: 'asc' } } } });
    for (const item of order.items) await db.orderPackagingGroup.create({ data: { orderId: order.id, sequence: item.sequence, mode: 'SINGLE_STYLE', actualBagCount: 1000, lines: { create: { orderItemId: item.id, unitsPerBag: 1 } } } });
    return order;
  }

  async function register(jobId: string, mode: Completion['mode'], workDate: string, extra: Partial<Completion> = {}) {
    return registerProductionCompletion({ jobId, revision: (await jobOf(jobId)).revision, quantity: '1000', mode, workDate, reason: '核对原始生产记录', ...extra }, admin);
  }
  async function correct(jobId: string) {
    return correctProductionRegistration({ jobId, revision: (await jobOf(jobId)).revision, requestKey: randomUUID(), reason: '误登记，未实际生产', notActuallyProduced: true }, admin);
  }
  async function attendance(workerId: string, day: string, workUnits = 0.5) {
    await db.attendance.create({ data: { workerId, date: new Date(`${day}T00:00:00Z`), workUnits, roleSnapshot: 'WORKER', workerTypeSnapshot: 'MACHINE', identitySnapshotVerified: true, createdById: admin.id } });
  }
  /** 只修改交期并通过审批，返回新版任务。 */
  async function changePromisedDate(orderId: string, promisedDate: string) {
    const before = await db.order.findUniqueOrThrow({ where: { id: orderId } });
    const request = await createOrderChangeRequest({ orderId, expectedRevision: before.revision, expectedWorkOrderVersion: before.workOrderVersion, type: 'MODIFY', modifyKind: 'OTHER', reason: '只调整交期', items: [], promisedDate: new Date(promisedDate) }, sales);
    const quote = await previewOrderChangeRequestPricing(request.id, admin);
    await reviewOrderChangeRequest({ requestId: request.id, decision: 'APPROVE', reviewRemark: '继续原任务', expectedPriceRevision: quote.priceRevision, expectedProductionFactsToken: quote.productionFactsToken, pendingChargeResolutions: [] }, admin);
    const after = await db.order.findUniqueOrThrow({ where: { id: orderId } });
    return db.productionJob.findMany({ where: { orderId, workOrderVersion: after.workOrderVersion }, orderBy: { sourceKey: 'asc' } });
  }

  return { admin, sales, createAccounts, newWorker, newPacker, confirmedOrder, releasedOrder, releasedStyles, register, correct, attendance, changePromisedDate, jobOf };
}

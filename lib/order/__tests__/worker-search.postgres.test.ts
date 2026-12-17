import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { db } from '@/lib/db';
import { publishProductionDispatch } from '@/lib/production/dispatch';
import { currentDispatchTargets } from '@/lib/production/dispatch-targets';
import { reviewProductionFact } from '@/lib/production/fact-review';
import { activateProductionOperationsInTx } from '@/lib/production/operation-materialization-service';
import { assignedProduction, isolatedDatabase } from '@/lib/production/__tests__/fixtures/assigned-production';
import { loadAdminOrderWorkspace } from '../admin-workspace';
import { adminOrderExportParamsFromQuery, parseAdminOrderWorkspaceQuery } from '../admin-workspace-query';
import { deleteOrderExportArtifact } from '../export-artifact';
import { processQueuedOrderExport, requestOrderExport, type OrderExportParams } from '../export';

vi.mock('server-only', () => ({}));
vi.mock('@/lib/notification/dispatch', () => ({ dispatchNotification: vi.fn() }));

const pg = isolatedDatabase ? describe : describe.skip;
const facts = assignedProduction('worker_search');
const DAY = '2026-11-23';

const uniqueName = (label: string) => `${label}${randomUUID().slice(0, 8)}`;
const orderNoOf = async (orderId: string) => (await db.order.findUniqueOrThrow({ where: { id: orderId } })).orderNo;

async function exportedCount(params: OrderExportParams) {
  const request = await requestOrderExport({ actor: facts.admin, requestKey: randomUUID(), scope: 'filtered', params, durable: false });
  await processQueuedOrderExport(request.id);
  const saved = await db.orderExport.findUniqueOrThrow({ where: { id: request.id } });
  await deleteOrderExportArtifact(saved.artifactName!);
  return saved.matchedOrderCount;
}

/** 同一组条件在工单列表、当前筛选导出和旧链接导出中各查到几张。 */
async function found(params: Record<string, string>) {
  const { query, issues } = parseAdminOrderWorkspaceQuery({ queue: 'all', ...params });
  expect(issues).toEqual([]);
  const page = await loadAdminOrderWorkspace(facts.admin, query);
  expect(page.rows).toHaveLength(page.total);
  expect(page.counts.queues.all).toBe(page.total);
  return { list: page.total, exported: await exportedCount(adminOrderExportParamsFromQuery(query)), savedLink: await exportedCount(params) };
}
const each = (count: number) => ({ list: count, exported: count, savedLink: count });

/** 原师傅确认没有生产后，把本版全部任务改派给另一位师傅。 */
async function reassign(orderId: string, workerId: string) {
  const order = await db.order.findUniqueOrThrow({ where: { id: orderId } });
  const jobs = await db.productionJob.findMany({ where: { orderId, workOrderVersion: order.workOrderVersion } });
  for (const job of jobs) await reviewProductionFact({ jobId: job.id, jobRevision: job.revision, reviewRevision: -1, mode: 'UNPRODUCED', reason: '原师傅确认尚未开工', notActuallyProduced: true }, facts.admin);
  const { targets } = await currentDispatchTargets(db, orderId);
  await publishProductionDispatch({ requestKey: randomUUID(), orders: [{ id: orderId, revision: order.revision, version: order.workOrderVersion, assignments: Object.fromEntries(targets.map(target => [target.key, workerId])) }] }, facts.admin);
}

pg.sequential('按师傅查询工单 · 真实数据库', { timeout: 60_000 }, () => {
  beforeAll(facts.createAccounts);

  it('派工后和完工后，按师傅编号或全名都能在列表和导出中找到工单', async () => {
    const name = uniqueName('查询师傅');
    const worker = await facts.newWorker(name);
    const { orderId, jobs: [job] } = await facts.releasedOrder([worker], DAY);
    const orderNo = await orderNoOf(orderId);

    expect(await found({ orderNo })).toEqual(each(1));
    expect(await found({ orderNo, workerId: worker.id })).toEqual(each(1));
    expect(await found({ q: name })).toEqual(each(1));

    await facts.register(job!.id, 'BACKFILL', DAY);
    expect(await found({ orderNo, workerId: worker.id })).toEqual(each(1));
    expect(await found({ q: name })).toEqual(each(1));
  });

  it('师傅改名后，按工单上显示的姓名和账号现用姓名都能找到', async () => {
    const [assignedName, currentName] = [uniqueName('原名师傅'), uniqueName('现名师傅')];
    const worker = await facts.newWorker(assignedName);
    await facts.releasedOrder([worker], DAY);
    await db.user.update({ where: { id: worker.id }, data: { displayName: currentName } });
    expect(await found({ q: assignedName })).toEqual(each(1));
    expect(await found({ q: currentName })).toEqual(each(1));
  });

  it('改派后只能按现在的师傅找到工单', async () => {
    const [formerName, currentName] = [uniqueName('原派师傅'), uniqueName('接手师傅')];
    const [former, current] = [await facts.newWorker(formerName), await facts.newWorker(currentName)];
    const { orderId } = await facts.releasedOrder([former], DAY);
    await reassign(orderId, current.id);

    expect(await found({ workerId: former.id })).toEqual(each(0));
    expect(await found({ q: formerName })).toEqual(each(0));
    expect(await found({ workerId: current.id })).toEqual(each(1));
    expect(await found({ q: currentName })).toEqual(each(1));
  });

  it('改版后新增数量改派给另一位师傅，旧版本完成过的师傅不再按负责人命中', async () => {
    const [formerName, currentName] = [uniqueName('旧版师傅'), uniqueName('新版师傅')];
    const [former, current] = [await facts.newWorker(formerName), await facts.newWorker(currentName)];
    const { orderId, jobs: [job] } = await facts.releasedOrder([former], DAY);
    await facts.register(job!.id, 'BACKFILL', DAY);
    await db.$transaction(async tx => {
      await tx.orderItem.updateMany({ where: { orderId }, data: { quantity: 1300 } });
      await tx.orderPackagingGroup.updateMany({ where: { orderId }, data: { actualBagCount: 1300 } });
      await tx.order.update({ where: { id: orderId }, data: { workOrderVersion: 2 } });
      await activateProductionOperationsInTx(tx, orderId, facts.admin, undefined, { targetStatus: 'PACKING', allowVersionRematerialization: true });
    });
    expect(await found({ workerId: former.id })).toEqual(each(1));

    await reassign(orderId, current.id);
    expect(await db.productionJob.findMany({ where: { orderId }, orderBy: { workOrderVersion: 'asc' }, select: { workOrderVersion: true, workerId: true, status: true } }))
      .toEqual([{ workOrderVersion: 1, workerId: former.id, status: 'COMPLETED' }, { workOrderVersion: 2, workerId: current.id, status: 'PENDING' }]);
    expect(await found({ workerId: former.id })).toEqual(each(0));
    expect(await found({ q: formerName })).toEqual(each(0));
    expect(await found({ workerId: current.id })).toEqual(each(1));
    expect(await found({ q: currentName })).toEqual(each(1));
  });

  it('同时筛选款式名称时，师傅须负责该款式', async () => {
    const [first, second] = [await facts.newWorker('首款师傅'), await facts.newWorker('次款师傅')];
    await facts.releasedOrder([first, second], DAY);
    expect(await found({ workerId: first.id, itemName: '验收款1' })).toEqual(each(1));
    expect(await found({ workerId: first.id, itemName: '验收款2' })).toEqual(each(0));
    expect(await found({ workerId: second.id, itemName: '验收款2', paperType: '珠光纸' })).toEqual(each(1));
  });

  it('已取消的任务不算师傅负责；历史任务仍可按师傅查询', async () => {
    const name = uniqueName('取消师傅');
    const worker = await facts.newWorker(name);
    const { orderId } = await facts.releasedOrder([worker], DAY);
    await db.productionJob.updateMany({ where: { orderId }, data: { status: 'CANCELLED' } });
    expect(await found({ workerId: worker.id })).toEqual(each(0));
    expect(await found({ q: name })).toEqual(each(0));

    const legacy = await facts.confirmedOrder([['亚金']]);
    await db.productionTask.create({ data: { orderItemId: legacy.items[0]!.id, workerId: worker.id, craftId: legacy.items[0]!.crafts[0]!, plannedQty: 1000 } });
    expect(await found({ workerId: worker.id })).toEqual(each(1));
    expect(await found({ q: name })).toEqual(each(1));
    expect(await found({ workerId: worker.id, taskStatus: 'PENDING' })).toEqual(each(1));
  });
});

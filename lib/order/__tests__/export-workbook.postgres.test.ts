import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Prisma } from '@/generated/prisma/client';
import { confirmCurrentBill } from '@/lib/agent-monthly-billing/__tests__/confirm-current-bill';
import { parseAnalyticsFilters } from '@/lib/analytics/filters';
import { getAnalyticsReport } from '@/lib/analytics/service';
import { todayShanghai } from '@/lib/dashboard/shanghai-clock';
import { db } from '@/lib/db';
import { formatDateTimeShanghai } from '@/lib/format/dates';
import { assignedProduction, isolatedDatabase } from '@/lib/production/__tests__/fixtures/assigned-production';
import { getAdminProductionDetail } from '@/lib/production/admin-production-detail';
import { reviewProductionFact } from '@/lib/production/fact-review';
import { closeProductionWageSupplement } from '@/lib/production/wage-supplement';
import { lockPieceworkSettlement } from '@/lib/salary/piecework-settlement';
import { allocateProductionWages } from '@/lib/salary/production-wages';
import { readWorkbookSheets } from '@/tests/durable/_xlsx';
import { feeEditorCommand } from '../admin-fee-draft';
import { createOrderChangeRequest, previewOrderCancellationSettlement, reviewOrderChangeRequest } from '../change-request';
import { loadAdminOrderWorkspace } from '../admin-workspace';
import { adminOrderExportParamsFromQuery, parseAdminOrderWorkspaceQuery } from '../admin-workspace-query';
import { processQueuedOrderExport, requestOrderExport } from '../export';
import { orderExportArtifactPath } from '../export-artifact';
import { recordRenderedPrintInTx } from '../print-jobs';
import { finalizeOrderPricing, previewOrderPricingReview } from '../pricing-review';
import { createExternalDraft, submitWithLatestQuote } from './fixtures/external-order';

vi.mock('server-only', () => ({}));
vi.mock('@/lib/notification/dispatch', () => ({ dispatchNotification: vi.fn(), enqueueNotificationInTransaction: vi.fn() }));

/** 工单清单写好、各工作表尚未查询时执行一次。 */
const afterManifest = vi.hoisted(() => ({ run: null as (() => Promise<void>) | null }));
vi.mock('@/lib/export/line-manifest', async (original) => {
  const actual = await original<typeof import('@/lib/export/line-manifest')>();
  return { ...actual, writeLineManifest: async (...args: Parameters<typeof actual.writeLineManifest>) => {
    await actual.writeLineManifest(...args);
    const run = afterManifest.run;
    afterManifest.run = null;
    await run?.();
  } };
});

const pg = isolatedDatabase ? describe : describe.skip;
const facts = assignedProduction('export_workbook');
/** 其他套件不使用的日期。 */
const workDay = '2026-12-03';

async function readExport(exportId: string) {
  const ready = await db.orderExport.findUniqueOrThrow({ where: { id: exportId } });
  expect(ready.status).toBe('READY');
  return readWorkbookSheets(await readFile(orderExportArtifactPath(ready.artifactName!)));
}

async function exportOrders(selectedOrderIds: string[]) {
  const created = await requestOrderExport({ actor: facts.admin, requestKey: randomUUID(), scope: 'selected', params: {}, selectedOrderIds, durable: false });
  await processQueuedOrderExport(created.id);
  return readExport(created.id);
}

pg.sequential('工单导出文件内容 · 真实数据库', { timeout: 120_000 }, () => {
  let artifactDir: string;
  beforeAll(async () => {
    artifactDir = await mkdtemp(join(tmpdir(), 'order-export-'));
    vi.stubEnv('ORDER_EXPORT_ARTIFACT_DIR', artifactDir);
    await facts.createAccounts();
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    await rm(artifactDir, { recursive: true, force: true });
  });

  describe('待补录提成筛选', () => {
    /** 提成待补录、该日已结算后补登记待补发、该日已结算后上调待补发，以及一张提成已登记的工单。 */
    async function pendingWageOrders() {
      const names = { unpriced: '', late: '', supplement: '', paid: '' };
      const orderNoOf = async (orderId: string) => (await db.order.findUniqueOrThrow({ where: { id: orderId } })).orderNo;

      const unpriced = await facts.releasedOrder([await facts.newWorker()], workDay);
      await db.productionJob.update({ where: { id: unpriced.jobs[0]!.id }, data: { manualPricing: true } });
      await facts.register(unpriced.jobs[0]!.id, 'BACKFILL', workDay);
      expect((await db.productionWage.findFirstOrThrow({ where: { jobId: unpriced.jobs[0]!.id } })).amount).toBeNull();
      names.unpriced = await orderNoOf(unpriced.orderId);

      const worker = await facts.newWorker();
      const [supplement, late, paid] = [await facts.releasedOrder([worker], workDay), await facts.releasedOrder([worker], workDay), await facts.releasedOrder([await facts.newWorker()], workDay)];
      await facts.register(supplement.jobs[0]!.id, 'BACKFILL', workDay);
      await lockPieceworkSettlement({ reporterId: worker.id, workDate: workDay, actor: facts.admin });
      await facts.register(late.jobs[0]!.id, 'BACKFILL', workDay, { confirmedSettledDay: true });
      expect((await db.productionFactReview.findUniqueOrThrow({ where: { jobId: late.jobs[0]!.id } })).status).toBe('WAGES_DUE');
      const wage = await db.productionWage.findFirstOrThrow({ where: { jobId: supplement.jobs[0]!.id } });
      await allocateProductionWages({ jobId: supplement.jobs[0]!.id, requestKey: randomUUID(), reason: '核对后上调',
        allocations: [{ workerId: worker.id, amount: wage.amount!.plus(10).toFixed(2), expectedRevision: wage.revision, expectedSettledAmount: wage.amount!.toFixed(2) }] }, facts.admin);
      expect((await db.productionWageSupplement.findFirstOrThrow({ where: { jobId: supplement.jobs[0]!.id } })).status).toBe('DUE');
      await facts.register(paid.jobs[0]!.id, 'BACKFILL', workDay);
      names.supplement = await orderNoOf(supplement.orderId);
      names.late = await orderNoOf(late.orderId);
      names.paid = await orderNoOf(paid.orderId);
      return names;
    }

    it('导出与列表使用同一条件，三种待补提成都包含，已登记提成的工单不包含', async () => {
      const orders = await pendingWageOrders();
      const { query, issues } = parseAdminOrderWorkspaceQuery({ queue: 'all', pendingWages: 'yes', submitterId: facts.sales.id });
      expect(issues).toEqual([]);
      const { rows } = await loadAdminOrderWorkspace(facts.admin, query);
      const listed = rows.map((row) => row.orderNo).sort();
      expect(listed).toEqual([orders.unpriced, orders.late, orders.supplement].sort());
      // 每张工单都写明列出的原因：待补录，或哪一位师傅待补发。
      const reasons = Object.fromEntries(rows.map((row) => [row.orderNo, [row.pendingProductionWages, row.wagesDue?.map((due) => [due.version, due.workerName])]]));
      expect(reasons).toEqual({ [orders.unpriced]: [true, []], [orders.late]: [false, [[1, '生产师傅']]], [orders.supplement]: [false, [[1, '生产师傅']]] });

      const request = { actor: facts.admin, requestKey: randomUUID(), scope: 'filtered' as const, params: adminOrderExportParamsFromQuery(query), durable: false };
      const created = await requestOrderExport(request);
      expect((await requestOrderExport(request)).id).toBe(created.id);
      await processQueuedOrderExport(created.id);
      const sheets = await readExport(created.id);
      expect(sheets['工单']!.map((row) => row['工单号']).sort()).toEqual(listed);
      expect(listed).not.toContain(orders.paid);
    });
  });

  describe('金额与核价状态', () => {
    async function listedFee(orderId: string) {
      const { orderNo } = await db.order.findUniqueOrThrow({ where: { id: orderId } });
      const { query } = parseAdminOrderWorkspaceQuery({ queue: 'all', orderNo });
      return (await loadAdminOrderWorkspace(facts.admin, query)).rows[0]!.fee;
    }

    /** 两款混装，第二款是改尺寸的专版，须由管理员核价。 */
    async function manualPricingDraft() {
      const orderId = await createExternalDraft(facts.sales, { quantity: 1000, unitsPerBag: 1, mixedSecondStyle: true, customSizeSecondStyle: true, isSfCollect: true });
      const items = await db.orderItem.findMany({ where: { orderId }, orderBy: { sequence: 'asc' } });
      return { orderId, manualItemId: items[1]!.id };
    }

    it('草稿未报价、提交后待核价时总额和成交价留空并列出已知金额，核定为零后导出 0.00', async () => {
      const { orderId, manualItemId } = await manualPricingDraft();
      const draft = await exportOrders([orderId]);
      expect(draft['工单']![0]).toMatchObject({ 工单总额: null, 当前金额: null, 金额依据: null, 已知金额: null, 核价状态: '未报价' });
      expect(draft['款式']!.map((row) => [row['成交单价'], row['成交小计'], row['核价状态']])).toEqual([[null, null, '未报价'], [null, null, '未报价']]);
      expect(draft['包装组及组成']![0]).toMatchObject({ '每袋/盒单价': null, 小计: null, 核价状态: '未报价' });

      const { offered } = await submitWithLatestQuote(orderId, facts.sales);
      expect(offered.completeness).toBe('EXCLUDES_MANUAL_ITEMS');
      expect(await listedFee(orderId)).toMatchObject({ amount: null, source: 'PENDING' });
      const pending = await exportOrders([orderId]);
      expect(pending['工单']![0]).toMatchObject({ 工单总额: null, 当前金额: null, 金额依据: null, 已知金额: offered.total, 核价状态: '待核价' });
      expect(pending['款式']![0]!['核价状态']).toBe('已定价');
      expect(Number(pending['款式']![0]!['成交小计'])).toBeGreaterThan(0);
      expect(pending['款式']![1]).toMatchObject({ 成交单价: null, 一次性费用: null, 成交小计: null, 系统建议小计: null, 核价状态: '待核价' });
      // 混装组含待核价的款式，包装费同样待核价。
      expect(pending['包装组及组成']![0]).toMatchObject({ '每袋/盒单价': null, 小计: null, 核价状态: '待核价' });

      const review = await previewOrderPricingReview(orderId, facts.admin, new Date(), true);
      const groupId = review.packagingGroups[0]!.packagingGroupId;
      await finalizeOrderPricing(feeEditorCommand(review, { [`${manualItemId}:unit`]: '0', [`${manualItemId}:fixed`]: '0', [`${groupId}:unit`]: '0' }, '本款免费'), facts.admin);
      const fee = await listedFee(orderId);
      // 列表在金额旁标“估”，导出在依据里写明。
      expect(fee).toMatchObject({ source: 'CONFIRMED', estimated: true });
      const confirmed = await exportOrders([orderId]);
      expect(confirmed['工单']![0]).toMatchObject({ 工单总额: fee.amount, 当前金额: fee.amount, 金额依据: '确认金额（含暂估费用）', 已知金额: null, 核价状态: '管理员终价已确认' });
      expect(confirmed['款式']![1]).toMatchObject({ 成交单价: '0.0000', 一次性费用: '0.00', 成交小计: '0.00', 核价状态: '已定价' });
      expect(confirmed['包装组及组成']![0]).toMatchObject({ '每袋/盒单价': '0.0000', 小计: '0.00', 核价状态: '已定价' });
    });
  });

  describe('取消结算', () => {
    /** 提交后由销售申请取消，管理员按指定金额批准。 */
    async function cancelledOrder(settleFee: string) {
      const orderId = await createExternalDraft(facts.sales, { quantity: 1000, unitsPerBag: 1 });
      await submitWithLatestQuote(orderId, facts.sales);
      const order = await db.order.findUniqueOrThrow({ where: { id: orderId } });
      const request = await createOrderChangeRequest({ orderId, expectedRevision: order.revision, expectedWorkOrderVersion: order.workOrderVersion,
        type: 'CANCEL', reason: '客户不再需要', items: [] }, facts.sales);
      const preview = await previewOrderCancellationSettlement({ requestId: request.id, producedQty: 0 }, facts.admin);
      await reviewOrderChangeRequest({ requestId: request.id, decision: 'APPROVE', reviewRemark: null, producedQty: 0, pendingChargeResolutions: [],
        expectedPriceRevision: preview.priceRevision, expectedQuoteToken: preview.quoteToken, expectedProductionFactsToken: preview.productionFactsToken,
        settleFee, settleFeeAdjustmentReason: '与客户核定' }, facts.admin);
      const cancelled = await db.order.findUniqueOrThrow({ where: { id: orderId } });
      expect(cancelled).toMatchObject({ status: 'CANCELLED' });
      expect(cancelled.settledFee?.toFixed(2)).toBe(settleFee);
      return cancelled;
    }

    it('按结算金额筛选时导出与列表一致，保留原总额并列出当前金额、依据和取消结算金额（含零元）', async () => {
      const charged = await cancelledOrder('13.00');
      const free = await cancelledOrder('0.00');
      const original = charged.totalAmount.toFixed(2);
      expect(Number(original)).toBeGreaterThan(14);

      // 金额上限低于原总额、高于结算金额：列表按结算金额筛中并合计。
      const { query, issues } = parseAdminOrderWorkspaceQuery({ queue: 'all', submitterId: facts.sales.id, status: 'CANCELLED', amountMax: '14' });
      expect(issues).toEqual([]);
      const workspace = await loadAdminOrderWorkspace(facts.admin, query);
      expect(workspace.rows.map((row) => row.orderNo).sort()).toEqual([charged.orderNo, free.orderNo].sort());
      expect(workspace.summary.effectiveFee).toBe('13.00');

      const created = await requestOrderExport({ actor: facts.admin, requestKey: randomUUID(), scope: 'filtered', params: adminOrderExportParamsFromQuery(query), durable: false });
      await processQueuedOrderExport(created.id);
      const sheets = await readExport(created.id);
      const byNo = new Map(sheets['工单']!.map((row) => [row['工单号'], row]));
      expect([...byNo.keys()].sort()).toEqual([charged.orderNo, free.orderNo].sort());
      expect(byNo.get(charged.orderNo)).toMatchObject({ 工单总额: original, 当前金额: '13.00', 金额依据: '结算金额' });
      expect(byNo.get(free.orderNo)).toMatchObject({ 工单总额: free.totalAmount.toFixed(2), 当前金额: '0.00', 金额依据: '结算金额' });
      const requests = new Map(sheets['修改申请']!.map((row) => [row['工单号'], row]));
      expect(requests.get(charged.orderNo)).toMatchObject({ 申请类型: '取消申请', 申请状态: '已同意', 已生产数量: '0', 取消结算金额: '13.00' });
      expect(requests.get(free.orderNo)).toMatchObject({ 申请类型: '取消申请', 申请状态: '已同意', 已生产数量: '0', 取消结算金额: '0.00' });
    });
  });

  describe('生产任务', () => {
    it('单人派工的任务每个一行，列出负责师傅、完成数量和完成时间', async () => {
      const worker = await facts.newWorker();
      const { orderId, jobs } = await facts.releasedStyles([{ worker, foilColors: ['亚金'] }, { worker, foilColors: ['红金'] }], workDay);
      const shared = jobs.find((job) => (job.snapshot as { items: unknown[] }).items.length === 2)!;
      await facts.register(shared.id, 'BACKFILL', workDay, { quantity: '2000' });
      const done = await db.productionJob.findUniqueOrThrow({ where: { id: shared.id } });

      const sheets = await exportOrders([orderId]);
      const rows = sheets['生产任务']!;
      expect(rows).toHaveLength(jobs.length);
      expect(rows.find((row) => row['工艺'] === shared.label)).toMatchObject({
        款式序号: '1、2', 款式名称: '验收款1、验收款2', 师傅: shared.workerName, 任务状态: '已完工', 计划数量: '2000', 完成数量: '2000',
        完成时间: formatDateTimeShanghai(done.completedAt!), 任务来源: '单人派工', 工单版本: '1',
      });

      // 改单生成新版本后，旧版本只保留已完工的任务；新版本沿用已完成的数量，不重复计入完成数量。
      const current = await facts.changePromisedDate(orderId, '2027-01-20');
      expect(current.map((job) => [job.sourceKey, job.status, job.plannedQty.toString()])).toEqual([[shared.sourceKey, 'CARRIED', '0']]);
      const after = (await exportOrders([orderId]))['生产任务']!;
      expect(after.map((row) => [row['工艺'], row['工单版本'], row['任务状态'], row['计划数量'], row['完成数量']])).toEqual([
        [shared.label, '1', '已完工', '2000', '2000'],
        [shared.label, '2', '沿用已产，无新增生产', '0', null],
      ]);
    });

    describe('锁定日的提成与经营分析一致', () => {
      const AMOUNT_COLUMN = 3;
      /** 同一位师傅两张工单：第一张登记后锁定当日工资，第二张在锁定后补登记。 */
      async function settledDay(manualPricing = false) {
        const worker = await facts.newWorker();
        const [raised, late] = [await facts.releasedOrder([worker], workDay), await facts.releasedOrder([worker], workDay)];
        await facts.register(raised.jobs[0]!.id, 'BACKFILL', workDay);
        await lockPieceworkSettlement({ reporterId: worker.id, workDate: workDay, actor: facts.admin });
        if (manualPricing) await db.productionJob.update({ where: { id: late.jobs[0]!.id }, data: { manualPricing: true } });
        await facts.register(late.jobs[0]!.id, 'BACKFILL', workDay, { confirmedSettledDay: true });
        await db.order.updateMany({ where: { id: { in: [raised.orderId, late.orderId] } }, data: { submittedAt: new Date() } });
        return { worker, raised: { orderId: raised.orderId, jobId: raised.jobs[0]!.id }, late: { orderId: late.orderId, jobId: late.jobs[0]!.id } };
      }
      async function raise(jobId: string, workerId: string, increase: number) {
        const wage = await db.productionWage.findFirst({ where: { jobId, workerId } });
        const settled = wage?.amount ?? new Prisma.Decimal(200);
        await allocateProductionWages({ jobId, requestKey: randomUUID(), reason: '核对后上调',
          allocations: [{ workerId, amount: settled.plus(increase).toFixed(2), expectedRevision: wage?.revision ?? -1, expectedSettledAmount: settled.toFixed(2) }] }, facts.admin);
      }
      async function amounts(orderId: string) {
        const today = todayShanghai();
        const report = await getAnalyticsReport(facts.admin, parseAnalyticsFilters({ from: today, to: today, sales: facts.sales.id, view: 'costs' }), true);
        const analytics = report.details.rows.find((row) => row[0]!.href === `/orders/${orderId}`)!;
        const rows = (await exportOrders([orderId]))['生产任务']!;
        expect(rows).toHaveLength(1);
        return { exported: rows[0]!['计件金额'], analytics: analytics[AMOUNT_COLUMN]!.value };
      }

      it('上调的部分计入导出金额，补付关闭后不变', async () => {
        const { worker, raised } = await settledDay();
        expect(await amounts(raised.orderId)).toEqual({ exported: '200.00', analytics: '200.00' });
        await raise(raised.jobId, worker.id, 50);
        expect(await amounts(raised.orderId)).toEqual({ exported: '250.00', analytics: '250.00' });
        const due = await db.productionWageSupplement.findFirstOrThrow({ where: { jobId: raised.jobId } });
        await closeProductionWageSupplement({ supplementId: due.id, revision: due.revision, reason: '已线下补付' }, facts.admin);
        expect(await amounts(raised.orderId)).toEqual({ exported: '250.00', analytics: '250.00' });
      });

      it('锁定后补登记的提成计入导出金额，再次上调和补付关闭后仍一致', async () => {
        const { worker, late } = await settledDay();
        expect(await db.productionWage.count({ where: { jobId: late.jobId } })).toBe(0);
        expect(await amounts(late.orderId)).toEqual({ exported: '200.00', analytics: '200.00' });
        await raise(late.jobId, worker.id, 30);
        expect(await amounts(late.orderId)).toEqual({ exported: '230.00', analytics: '230.00' });
        const review = await db.productionFactReview.findUniqueOrThrow({ where: { jobId: late.jobId }, include: { job: true } });
        await reviewProductionFact({ jobId: late.jobId, jobRevision: review.job.revision, reviewRevision: review.revision, mode: 'DISMISS_WAGE', reason: '已线下补付' }, facts.admin);
        expect(await amounts(late.orderId)).toEqual({ exported: '230.00', analytics: '230.00' });
      });

      it('补登记的提成尚未核定时导出留空', async () => {
        const { late } = await settledDay(true);
        expect((await amounts(late.orderId)).exported).toBeNull();
      });

      /** 误登记在锁定前已更正，留下一条 0 元工资；锁定后同日实际生产再补登记。 */
      async function correctedThenLate(manualPricing = false) {
        const worker = await facts.newWorker();
        const { orderId, jobs: [job] } = await facts.releasedOrder([worker], workDay);
        if (manualPricing) await db.productionJob.update({ where: { id: job!.id }, data: { manualPricing: true } });
        await facts.register(job!.id, 'BACKFILL', workDay);
        await facts.correct(job!.id);
        await facts.attendance(worker.id, workDay);
        await lockPieceworkSettlement({ reporterId: worker.id, workDate: workDay, actor: facts.admin });
        await facts.register(job!.id, 'BACKFILL', workDay, { confirmedSettledDay: true });
        await db.order.update({ where: { id: orderId }, data: { submittedAt: new Date() } });
        return { orderId, jobId: job!.id, worker };
      }

      it('误登记更正后同日再补登记的提成计入导出金额，上调只补发增加的部分', async () => {
        const { orderId, jobId, worker } = await correctedThenLate();
        expect(await amounts(orderId)).toEqual({ exported: '200.00', analytics: '200.00' });
        const detail = (await getAdminProductionDetail(orderId, facts.admin)).jobs.find((row) => row.id === jobId)!;
        expect(detail.settledBaselines[worker.id]).toBe('200.00');
        const wage = await db.productionWage.findFirstOrThrow({ where: { jobId, workerId: worker.id } });
        await allocateProductionWages({ jobId, requestKey: randomUUID(), reason: '核对后上调',
          allocations: [{ workerId: worker.id, amount: '230.00', expectedRevision: wage.revision, expectedSettledAmount: '200.00' }] }, facts.admin);
        expect((await db.productionWageSupplement.findFirstOrThrow({ where: { jobId } })).commissionAmount.toFixed(2)).toBe('30.00');
        expect(await amounts(orderId)).toEqual({ exported: '230.00', analytics: '230.00' });
        const review = await db.productionFactReview.findUniqueOrThrow({ where: { jobId }, include: { job: true } });
        await reviewProductionFact({ jobId, jobRevision: review.job.revision, reviewRevision: review.revision, mode: 'DISMISS_WAGE', reason: '已线下补付' }, facts.admin);
        expect(await amounts(orderId)).toEqual({ exported: '230.00', analytics: '230.00' });
      });

      it('误登记更正后同日再补登记、提成尚未核定时导出留空', async () => {
        const { orderId } = await correctedThenLate(true);
        expect((await amounts(orderId)).exported).toBeNull();
      });
    });
  });

  describe('待打印筛选', () => {
    const printQuery = (orderNo: string) => parseAdminOrderWorkspaceQuery({ queue: 'print', orderNo }).query;
    const listedCount = async (orderNo: string) => (await loadAdminOrderWorkspace(facts.admin, printQuery(orderNo))).rows.length;
    async function waitingPrint() {
      const { orderId } = await facts.releasedOrder([await facts.newWorker()], workDay);
      const order = await db.order.findUniqueOrThrow({ where: { id: orderId } });
      expect(await listedCount(order.orderNo)).toBe(1);
      const request = await requestOrderExport({ actor: facts.admin, requestKey: randomUUID(), scope: 'filtered', params: adminOrderExportParamsFromQuery(printQuery(order.orderNo)), durable: false });
      const print = () => db.$transaction((tx) => recordRenderedPrintInTx(tx,
        { orderId, workOrderVersion: order.workOrderVersion, attemptKey: `test-print:${randomUUID()}` }, facts.admin, async () => true));
      return { orderNo: order.orderNo, exportId: request.id, print };
    }
    const exportedPrint = async (exportId: string) => {
      const sheets = await readExport(exportId);
      return { orders: sheets['工单']!.map((row) => row['工单号']), actions: sheets['操作记录']!.map((row) => row['操作']) };
    };

    it('开始生成文件前已登记打印的工单不再导出', async () => {
      const { orderNo, exportId, print } = await waitingPrint();
      await processQueuedOrderExport(exportId, { assertLease: vi.fn().mockImplementationOnce(async () => { expect(await print()).toBe('MARKED'); }) });
      expect(await listedCount(orderNo)).toBe(0);
      expect(await exportedPrint(exportId)).toEqual({ orders: [], actions: [] });
    });

    it('生成文件期间才登记打印的工单仍导出，操作记录同样停留在打印之前', async () => {
      const { orderNo, exportId, print } = await waitingPrint();
      afterManifest.run = async () => { expect(await print()).toBe('MARKED'); };
      await processQueuedOrderExport(exportId);
      expect(afterManifest.run).toBeNull();
      expect(await listedCount(orderNo)).toBe(0);
      const { orders, actions } = await exportedPrint(exportId);
      expect(orders).toEqual([orderNo]);
      expect(actions).not.toContain('已打印');
    });
  });

  describe('账单关联', () => {
    it('列出现行销售月账的期间、销售、状态和入账金额', async () => {
      const settledAt = new Date('2003-05-12T04:00:00.000Z');
      const order = await db.order.create({ data: {
        orderNo: `${facts.sales.id}-bill`, customName: '月账关联', submitterId: facts.sales.id, createdById: facts.admin.id, submitterRole: 'SALES',
        settlementType: 'EXTERNAL_SALES', billingMode: 'CHARGE', status: 'SETTLED', priceRevision: 1, pricingStatus: 'ADMIN_CONFIRMED',
        pricingConfirmedAt: settledAt, pricingConfirmedById: facts.admin.id, processingAmount: '361.00', totalAmount: '361.00', confirmedFee: '361.00',
        settledFee: '361.00', settledAt, settlementContractVersion: 2, shippedAt: settledAt,
      } });
      const bill = await db.agentMonthlyBill.create({ data: {
        agentUserId: facts.sales.id, period: '2003-05', agentUsernameSnapshot: facts.sales.id, agentDisplayNameSnapshot: '月账测试销售',
      } });
      await confirmCurrentBill(bill.id, facts.admin);
      const { confirmedAt } = await db.agentMonthlyBill.findUniqueOrThrow({ where: { id: bill.id } });
      const item = await db.agentMonthlyBillItem.findUniqueOrThrow({ where: { orderId: order.id } });

      const sheets = await exportOrders([order.id]);
      expect(sheets['账单关联']).toEqual([{
        工单号: order.orderNo, 账单来源: '销售月账', 账单期间: '2003-05', 账单销售: '月账测试销售', 账单状态: '已确认·待收',
        本工单入账金额: '361.00', 发单时间: formatDateTimeShanghai(confirmedAt!), 结清时间: null, 关联时间: formatDateTimeShanghai(item.createdAt),
      }]);
    });
  });
});

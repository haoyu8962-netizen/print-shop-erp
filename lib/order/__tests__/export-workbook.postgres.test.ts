import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { db } from '@/lib/db';
import { assignedProduction, isolatedDatabase } from '@/lib/production/__tests__/fixtures/assigned-production';
import { lockPieceworkSettlement } from '@/lib/salary/piecework-settlement';
import { allocateProductionWages } from '@/lib/salary/production-wages';
import { readWorkbookSheets } from '@/tests/durable/_xlsx';
import { loadAdminOrderWorkspace } from '../admin-workspace';
import { adminOrderExportParamsFromQuery, parseAdminOrderWorkspaceQuery } from '../admin-workspace-query';
import { processQueuedOrderExport, requestOrderExport } from '../export';
import { orderExportArtifactPath } from '../export-artifact';

vi.mock('server-only', () => ({}));
vi.mock('@/lib/notification/dispatch', () => ({ dispatchNotification: vi.fn(), enqueueNotificationInTransaction: vi.fn() }));

const pg = isolatedDatabase ? describe : describe.skip;
const facts = assignedProduction('export_workbook');
/** 其他套件不使用的日期。 */
const workDay = '2026-12-03';

async function readExport(exportId: string) {
  const ready = await db.orderExport.findUniqueOrThrow({ where: { id: exportId } });
  expect(ready.status).toBe('READY');
  return readWorkbookSheets(await readFile(orderExportArtifactPath(ready.artifactName!)));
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
      const listed = (await loadAdminOrderWorkspace(facts.admin, query)).rows.map((row) => row.orderNo).sort();
      expect(listed).toEqual([orders.unpriced, orders.late, orders.supplement].sort());

      const request = { actor: facts.admin, requestKey: randomUUID(), scope: 'filtered' as const, params: adminOrderExportParamsFromQuery(query), durable: false };
      const created = await requestOrderExport(request);
      expect((await requestOrderExport(request)).id).toBe(created.id);
      await processQueuedOrderExport(created.id);
      const sheets = await readExport(created.id);
      expect(sheets['工单']!.map((row) => row['工单号']).sort()).toEqual(listed);
      expect(listed).not.toContain(orders.paid);
    });
  });
});

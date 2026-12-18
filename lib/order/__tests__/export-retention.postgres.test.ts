import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { reconcileExpiredBackgroundJobLeases } from '@/lib/background-jobs/lease-reaper';
import { cancelPendingBackgroundJob, failBackgroundJob, retryDeadBackgroundJob } from '@/lib/background-jobs/repository';
import { db } from '@/lib/db';
import { assignedProduction, isolatedDatabase } from '@/lib/production/__tests__/fixtures/assigned-production';
import { listRecentOrderExports, processQueuedOrderExport, requestOrderExport, type OrderExportScope } from '../export';
import { scrubTerminalOrderExportFilters } from '../export-retention';

vi.mock('server-only', () => ({}));

const pg = isolatedDatabase ? describe : describe.skip;
const facts = assignedProduction('export_retention');
const DAY_MS = 86_400_000;

pg.sequential('清理导出记录后保留导出范围 · 真实数据库', { timeout: 60_000 }, () => {
  let artifactDir: string;
  let orderIds: string[];
  beforeAll(async () => {
    artifactDir = await mkdtemp(join(tmpdir(), 'order-export-retention-'));
    vi.stubEnv('ORDER_EXPORT_ARTIFACT_DIR', artifactDir);
    await facts.createAccounts();
    orderIds = [(await facts.confirmedOrder([['亚金']])).id, (await facts.confirmedOrder([['亚金']])).id];
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    await rm(artifactDir, { recursive: true, force: true });
  });

  const requestOf = (scope: OrderExportScope, durable = false) => ({
    actor: facts.admin, requestKey: randomUUID(), scope, durable,
    params: (scope === 'filtered' ? { q: orderIds[0]! } : {}) as Record<string, string>,
    ...(scope === 'selected' ? { selectedOrderIds: orderIds } : {}),
  });
  const saved = (id: string) => db.orderExport.findUniqueOrThrow({ where: { id } });
  const listedScope = async (id: string) => (await listRecentOrderExports(facts.admin.id, 20)).find((row) => row.id === id)?.scope;

  it.each(['selected', 'filtered', 'all'] as const)('已生成的导出连续清理两次后范围仍为 %s，原请求重试返回同一记录', async (scope) => {
    const request = requestOf(scope);
    const created = await requestOrderExport(request);
    await processQueuedOrderExport(created.id);
    const ready = await saved(created.id);
    expect((await requestOrderExport(request)).id).toBe(created.id);

    for (let round = 0; round < 2; round += 1) {
      await scrubTerminalOrderExportFilters();
      expect(await saved(created.id)).toEqual(ready);
    }
    expect(ready).toMatchObject({ status: 'READY', filters: { scope } });
    expect(await listedScope(created.id)).toBe(scope);
    expect(await requestOrderExport(request)).toMatchObject({ id: created.id, scope, status: 'READY' });
  });

  /** 已入队的导出，任务正在最后一次执行。 */
  async function runningExport(scope: OrderExportScope) {
    const request = requestOf(scope, true);
    const created = await requestOrderExport(request);
    const jobId = (await saved(created.id)).backgroundJobId!;
    // 只让本用例的任务超过租约期限，不影响同库其他任务。
    const claimedAt = new Date(Date.now() - 400 * DAY_MS);
    const job = await db.backgroundJob.update({ where: { id: jobId }, data: {
      status: 'RUNNING', attempts: 3, lockedBy: 'retention-worker', lockedAt: claimedAt, heartbeatAt: claimedAt,
      attemptLogs: { create: { attempt: 3, workerId: 'retention-worker', startedAt: claimedAt } },
    } });
    return { request, created, job: { ...job, workerId: 'retention-worker', claimedAt } };
  }

  const terminations = {
    最后一次执行失败: async (scope: OrderExportScope) => {
      const running = await runningExport(scope);
      await failBackgroundJob(running.job, new Error('模拟失败'));
      return running;
    },
    执行进程中断后到期: async (scope: OrderExportScope) => {
      const running = await runningExport(scope);
      expect(await reconcileExpiredBackgroundJobLeases({ queue: 'HEAVY', leaseMs: 20 * DAY_MS })).toBeGreaterThan(0);
      return running;
    },
    管理员取消排队: async (scope: OrderExportScope) => {
      const request = requestOf(scope, true);
      const created = await requestOrderExport(request);
      const job = await db.backgroundJob.findUniqueOrThrow({ where: { id: (await saved(created.id)).backgroundJobId! } });
      expect(await cancelPendingBackgroundJob(job.id)).toBe(true);
      return { request, created, job };
    },
  };

  it.each(Object.entries(terminations).flatMap(([name, terminate]) => (['selected', 'filtered', 'all'] as const).map((scope) => [name, scope, terminate] as const)))(
    '%s时清除筛选参数并保留范围 %s', async (_name, scope, terminate) => {
      const { request, created, job } = await terminate(scope);
      expect(await saved(created.id)).toMatchObject({ status: 'FAILED', filters: { scope } });
      // 后台任务页的重试入口同样会清理这条记录。
      await db.backgroundJob.update({ where: { id: job.id }, data: { status: 'DEAD' } });
      expect(await retryDeadBackgroundJob(job.id)).toBe(false);
      expect((await saved(created.id)).filters).toEqual({ scope });
      expect(await listedScope(created.id)).toBe(scope);
      expect(await requestOrderExport(request)).toMatchObject({ id: created.id, scope, status: 'FAILED' });
    });

  it('曾被改成筛选结果的勾选导出，按保存的选择记录恢复范围，恢复前原请求也可重试', async () => {
    const request = requestOf('selected');
    const created = await requestOrderExport(request);
    await processQueuedOrderExport(created.id);
    await db.orderExport.update({ where: { id: created.id }, data: { filters: { scope: 'filtered' } } });

    expect((await requestOrderExport(request)).id).toBe(created.id);
    await scrubTerminalOrderExportFilters();
    expect((await saved(created.id)).filters).toEqual({ scope: 'selected' });
    expect(await listedScope(created.id)).toBe('selected');

    const filtered = requestOf('filtered');
    await requestOrderExport(filtered);
    await expect(requestOrderExport({ ...request, requestKey: filtered.requestKey })).rejects.toThrow('请求标识已用于其他导出范围');
    await expect(requestOrderExport({ ...request, selectedOrderIds: [...orderIds].reverse() })).rejects.toThrow('同一请求标识不能更换所选工单');
  });
});

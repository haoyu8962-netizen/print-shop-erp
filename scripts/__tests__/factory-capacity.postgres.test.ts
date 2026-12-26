import { randomUUID } from 'node:crypto';
import { expect, vi } from 'vitest';
import { postgres } from '@/tests/regression/isolated-postgres';

vi.mock('server-only', () => ({}));

postgres('单厂统计按上海月份汇总，重试只计一次到达，记录所有尝试耗时，忽略未来可执行任务', async () => {
  const { db } = await import('@/lib/db');
  const { readFactoryCapacity } = await import('../lib/factory-capacity');
  const rollback = new Error('撤销统计样本');
  await expect(db.$transaction(async tx => {
    const workerId = randomUUID();
    const at = new Date('1998-01-31T16:03:00Z');
    const ago = (ms: number) => new Date(at.getTime() - ms);
    const before = await readFactoryCapacity(tx, at);
    await tx.dailyDocumentSequence.createMany({ data: [
      { key: 'ORDER:19980201', value: 3_000 }, { key: 'ORDER:19980102', value: 17 },
      { key: 'ORDER:19980202', value: 1 }, { key: 'PO:19980201', value: 5 },
    ] });
    await tx.backgroundWorkerHeartbeat.createMany({ data: [
      { workerId, queue: 'HEAVY', version: 'test', startedAt: ago(300_000), lastSeenAt: ago(30_000) },
      { workerId: workerId + '-old', queue: 'HEAVY', version: 'test', startedAt: ago(300_000), lastSeenAt: ago(181_000) },
    ] });
    const job = { type: 'ORDER_PDF', queue: 'HEAVY' as const, payload: { marker: workerId }, createdAt: ago(70_000) };
    await tx.backgroundJob.createMany({ data: [
      { ...job, id: workerId, dedupeKey: workerId, status: 'SUCCEEDED', attempts: 2 },
      { ...job, dedupeKey: workerId + '-next', availableAt: ago(45_000) },
      { ...job, type: 'CDR_BUNDLE', dedupeKey: workerId + '-later', availableAt: ago(-10_000) },
      { ...job, dedupeKey: workerId + '-old', createdAt: ago(86_400_001), status: 'SUCCEEDED' },
      { ...job, queue: 'LIGHT', type: 'NOTIFICATION', dedupeKey: workerId + '-light' },
    ] });
    await tx.backgroundJobAttempt.createMany({ data: [
      { workerId, jobId: workerId, attempt: 1, status: 'FAILED', startedAt: ago(65_000), durationMs: 400 },
      { workerId, jobId: workerId, attempt: 2, status: 'SUCCEEDED', startedAt: ago(60_000), durationMs: 800 },
    ] });
    const report = await readFactoryCapacity(tx, at);
    expect(report.orderNumbers).toEqual([{ date: '19980201', used: 3_000, remaining: 6_999 }]);
    expect(report.months.map(m => m.period)).toEqual(['1998-02', '1998-01', '1997-12', '1997-11', '1997-10', '1997-09']);
    expect(report.heavy).toMatchObject({
      ready: before.heavy.ready + 1, activeWorkers: before.heavy.activeWorkers + 1, oldestReadyMs: 45_000,
      busiestMinutes: [{ minute: '1998-02-01 00:01', arrivals: 3, measured: 1, workerMs: 1200, maxFirstStartMs: 5000 }],
      byType: [
        { type: 'ORDER_PDF', arrivals: 2, peakPerMinute: 2, averageMs: 1200 },
        { type: 'CDR_BUNDLE', arrivals: 1, measured: 0, averageMs: null },
      ],
    });
    expect(JSON.stringify(report)).not.toContain(workerId);
    throw rollback;
  }, { isolationLevel: 'RepeatableRead' })).rejects.toBe(rollback);
});

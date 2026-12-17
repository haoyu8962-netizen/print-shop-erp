import { randomUUID } from 'node:crypto';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const { dispatch } = vi.hoisted(() => ({ dispatch: vi.fn<(...args: unknown[]) => Promise<void>>() }));
vi.mock('server-only', () => ({}));
vi.mock('@/lib/notification/dispatch', () => ({ dispatchNotification: dispatch }));

import type { BackgroundJob } from '@/generated/prisma/client';
import { db } from '@/lib/db';
import { recordAttendance } from '@/lib/attendance';
import { enqueueCronJob } from '@/lib/background-jobs/cron';
import { lightBackgroundJobHandlers } from '@/lib/background-jobs/handlers-light';
import { BACKGROUND_JOB_TYPES } from '@/lib/background-jobs/types';
import { runBackgroundWorker } from '@/lib/background-jobs/worker';
import { lockPieceworkSettlementsForDate } from '@/lib/salary/piecework-settlement';
import { failSettlementsAfter } from '@/lib/salary/__tests__/fixtures/settlement-fault';
import { runDailySalaryTask } from '../tasks';

const url = process.env.DATABASE_URL;
const isolated = !!url && url === process.env.E2E_DATABASE_URL && new URL(url).pathname.slice(1) === process.env.E2E_DATABASE_CONFIRM_DATABASE && /_e2e_/.test(new URL(url).pathname);
const pg = isolated ? describe : describe.skip;
const adminId = `cron_salary_${randomUUID()}`;
const admin = { id: adminId, role: 'ADMIN' as const, displayName: '日结测试管理员', username: adminId };
const date = '2026-11-17';

async function attendedWorker() {
  const id = `cron_salary_worker_${randomUUID()}`;
  await db.user.create({ data: { id, username: id, displayName: '日结测试师傅', role: 'WORKER', workerType: 'MACHINE', machineType: 'HAND_PRESS', employmentType: 'FULL_TIME', password: 'not-a-login-hash' } });
  await recordAttendance(id, date, { normalHours: '4', otHours: '0', workUnits: '0.5' }, admin);
  return id;
}

async function settledOnce(workerId: string) {
  const settlements = await db.pieceworkSettlement.findMany({ where: { reporterId: workerId, workDate: new Date(date) } });
  expect(settlements).toHaveLength(1);
  expect(settlements[0]!.status).toBe('LOCKED');
  expect(settlements[0]!.payableAmount.toFixed(2)).toBe('100.00');
  const audits = await db.businessAuditLog.findMany({ where: { entityType: 'PieceworkSettlement', entityId: settlements[0]!.id } });
  expect(audits).toHaveLength(1);
  return audits[0]!;
}

const scheduledAudit = {
  action: 'LOCK', actorId: null, actorRole: null, actorUsername: null, actorDisplayName: '系统日结',
  requestMetadata: { source: 'piecework-settlement', trigger: 'CRON_DAILY_SALARY' },
};

pg.sequential('定时日结 · isolated PostgreSQL', () => {
  beforeAll(async () => { await db.user.create({ data: { ...admin, password: 'not-a-login-hash' } }); });
  beforeEach(() => { dispatch.mockReset().mockResolvedValue(undefined); });

  it('直接执行时为出勤师傅锁定 100 元，并以定时任务为审计来源', async () => {
    expect(await db.user.count({ where: { OR: [{ id: 'system' }, { username: 'system' }] } })).toBe(0);
    const workerId = await attendedWorker();
    await expect(runDailySalaryTask(date)).resolves.toMatchObject({ status: 'ok', date, errorCount: 0 });
    expect(await settledOnce(workerId)).toMatchObject(scheduledAudit);
    await expect(runDailySalaryTask(date)).resolves.toMatchObject({ status: 'ok' });
    await settledOnce(workerId);
    expect(await db.user.count({ where: { OR: [{ id: 'system' }, { username: 'system' }] } })).toBe(0);
  });

  /** 经真实队列执行一次并等待失败，核对后调用 recover 恢复，再等待重试成功。 */
  async function failThenRetry(afterFailure: (job: BackgroundJob) => Promise<void>, recover: () => Promise<void>) {
    const { jobId } = await enqueueCronJob({ type: BACKGROUND_JOB_TYPES.CRON_DAILY_SALARY, scope: `${date}:${randomUUID()}`, payload: { date } });
    const stop = new AbortController();
    const worker = runBackgroundWorker({
      queue: 'LIGHT', workerId: `cron-salary-${randomUUID()}`, handlers: lightBackgroundJobHandlers, pollIntervalMs: 50, signal: stop.signal,
      excludedTypes: () => Object.values(BACKGROUND_JOB_TYPES).filter(type => type !== BACKGROUND_JOB_TYPES.CRON_DAILY_SALARY),
    });
    const read = () => db.backgroundJob.findUniqueOrThrow({ where: { id: jobId } });
    try {
      await vi.waitFor(async () => expect((await read()).attempts).toBe(1), { timeout: 10_000, interval: 50 });
      await vi.waitFor(async () => expect((await read()).status).toBe('PENDING'), { timeout: 10_000, interval: 50 });
      await afterFailure(await read());
      await recover();
      // 把下次执行时间提前到当前，直接验证重试。
      await db.$executeRaw`UPDATE "BackgroundJob" SET "availableAt" = now() WHERE id = ${jobId}`;
      await vi.waitFor(async () => expect((await read()).status).toBe('SUCCEEDED'), { timeout: 10_000, interval: 50 });
    } finally {
      stop.abort();
      await worker;
    }
    const finished = await read();
    expect(finished.attempts).toBe(2);
    return finished;
  }

  it('锁定后汇总通知失败，任务记录保留本轮已锁定的师傅，重试不重复结算或重复审计', async () => {
    const workerId = await attendedWorker();
    dispatch.mockRejectedValue(new Error('通知暂时不可用'));
    await failThenRetry(async job => {
      expect(await settledOnce(workerId)).toMatchObject(scheduledAudit);
      expect(job.result).toMatchObject({ settled: [{ reporterId: workerId, payableAmount: '100.00' }], errors: [] });
      expect(job.lastErrorCode).toBe('DailySalarySummaryError');
    }, async () => { dispatch.mockResolvedValue(undefined); });
    expect(await settledOnce(workerId)).toMatchObject(scheduledAudit);
  }, 40_000);

  it('逐人锁定中途数据库故障，任务记录保留已锁定、出错和未处理的师傅，重试补齐', async () => {
    const workerIds = [await attendedWorker(), await attendedWorker(), await attendedWorker()];
    const run = (sql: string) => db.$executeRawUnsafe(sql);
    const restore = await failSettlementsAfter(run, workerIds, 1);
    try {
      const finished = await failThenRetry(async job => {
        const saved = await db.pieceworkSettlement.findMany({ where: { reporterId: { in: workerIds } } });
        expect(saved).toHaveLength(1);
        expect(job.result).toMatchObject({
          settled: [{ reporterId: saved[0]!.reporterId, payableAmount: '100.00' }], errors: [],
          interrupted: { reporterId: expect.any(String), reporterName: '日结测试师傅' }, notAttemptedCount: 1,
        });
        expect(job.lastErrorCode).toBe('PieceworkSettlementBatchInterruptedError');
        expect(dispatch).not.toHaveBeenCalled();
      }, restore);
      expect(finished.result).toMatchObject({ status: 'ok', errorCount: 0 });
    } finally { await restore(); }
    for (const workerId of workerIds) expect(await settledOnce(workerId)).toMatchObject(scheduledAudit);
    expect(dispatch).toHaveBeenCalledTimes(1);
  }, 40_000);

  describe('执行权失效', () => {
    const lost = new Error('执行权已失效');
    const settledCount = (workerIds: string[]) => db.pieceworkSettlement.count({ where: { reporterId: { in: workerIds }, workDate: new Date(date) } });

    it('锁定第一位师傅后失效，不再锁定后续师傅，重新执行时补齐', async () => {
      await runDailySalaryTask(date);
      dispatch.mockClear();
      const workerIds = [await attendedWorker(), await attendedWorker()];
      const lease = new AbortController();
      const assertLease = async () => { if (await settledCount(workerIds) > 0) lease.abort(lost); };

      await expect(runDailySalaryTask(date, { signal: lease.signal, assertLease })).rejects.toBe(lost);
      expect(await settledCount(workerIds)).toBe(1);
      expect(dispatch).not.toHaveBeenCalled();

      await expect(runDailySalaryTask(date)).resolves.toMatchObject({ status: 'ok' });
      for (const workerId of workerIds) await settledOnce(workerId);
      expect(dispatch).toHaveBeenCalledTimes(1);
    });

    it('汇总金额期间失效，不发出汇总通知', async () => {
      const workerId = await attendedWorker();
      const lease = new AbortController();
      const assertLease = async () => { if (await settledCount([workerId]) > 0) setImmediate(() => lease.abort(lost)); };

      await expect(runDailySalaryTask(date, { signal: lease.signal, assertLease })).rejects.toBe(lost);
      await settledOnce(workerId);
      expect(dispatch).not.toHaveBeenCalled();
    });
  });

  it('管理员手工批量锁定保留真实操作者，之后定时执行不改写', async () => {
    const workerId = await attendedWorker();
    await lockPieceworkSettlementsForDate({ workDate: date, actor: admin });
    const manual = { actorId: admin.id, actorRole: 'ADMIN', actorUsername: admin.username, actorDisplayName: admin.displayName, requestMetadata: { source: 'piecework-settlement' } };
    expect(await settledOnce(workerId)).toMatchObject(manual);
    await runDailySalaryTask(date);
    expect(await settledOnce(workerId)).toMatchObject(manual);
  });

  it('定时与手工同时锁定时，每人每天仍只有一次结算和一条审计', async () => {
    const workerIds = await Promise.all([attendedWorker(), attendedWorker(), attendedWorker()]);
    await Promise.all([runDailySalaryTask(date), lockPieceworkSettlementsForDate({ workDate: date, actor: admin })]);
    for (const workerId of workerIds) {
      const audit = await settledOnce(workerId);
      expect([null, admin.id]).toContain(audit.actorId);
      expect(audit.actorDisplayName).toBe(audit.actorId ? admin.displayName : '系统日结');
    }
  });
});

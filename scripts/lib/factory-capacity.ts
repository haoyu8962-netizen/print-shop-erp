import type { Prisma } from '../../generated/prisma/client';
import { monthlyBillCandidateWhere } from '../../lib/agent-monthly-billing/generation';
import { agentBillPeriodRange } from '../../lib/agent-monthly-billing/period';
import { databaseNow } from '../../lib/background-jobs/clock';
import { WORKER_HEARTBEAT_ACTIVE_WINDOW_MS } from '../../lib/background-jobs/heartbeat-policy';
import { currentShanghaiMonth, todayShanghai } from '../../lib/dashboard/shanghai-clock';
import { MAX_DAILY_SEQUENCE } from '../../lib/order/order-number';
import { overdueReminderCounts } from '../../lib/order/overdue-scan';

type Tx = Prisma.TransactionClient;
type HeavyLoad = {
  type: string | null;
  minute: string | null;
  arrivals: number;
  measured: number;
  workerMs: number | null;
  averageMs: number | null;
  maxFirstStartMs: number | null;
};

async function heavyLoad(tx: Tx, at: Date) {
  const since = new Date(at.getTime() - 24 * 60 * 60_000);
  // 先合并每个任务的重试，保留首次开始时间，处理时间包含所有已记录的尝试。
  const rows = await tx.$queryRaw<HeavyLoad[]>`
    WITH recent AS (
      SELECT id, type, "createdAt" FROM "BackgroundJob"
      WHERE queue = 'HEAVY' AND "createdAt" >= ${since} AND "createdAt" < ${at}
    ), jobs AS (
      SELECT j.id, j.type, j."createdAt", min(a."startedAt") AS started, sum(a."durationMs") AS cost
        FROM recent j LEFT JOIN "BackgroundJobAttempt" a ON a."jobId" = j.id
        GROUP BY j.id, j.type, j."createdAt"
    ), buckets AS (
      SELECT *, date_trunc('minute', "createdAt" AT TIME ZONE 'UTC' AT TIME ZONE 'Asia/Shanghai') AS minute
      FROM jobs
    )
    SELECT type, to_char(minute, 'YYYY-MM-DD HH24:MI') AS minute, count(*)::int AS arrivals,
           count(cost)::int AS measured, sum(cost)::float8 AS "workerMs", round(avg(cost))::float8 AS "averageMs",
           round(max(extract(epoch FROM (started - "createdAt"))) * 1000)::float8 AS "maxFirstStartMs"
    FROM buckets GROUP BY GROUPING SETS ((type), (minute), (type, minute))
    ORDER BY arrivals DESC, minute DESC, type`;
  const byType = rows.filter(row => row.minute === null).map(row => ({
    ...row, peakPerMinute: rows.find(bucket => bucket.type === row.type && bucket.minute !== null)?.arrivals ?? 0,
  }));
  const [queue] = await tx.$queryRaw<Array<{ ready: number; running: number; oldestReadyMs: number | null }>>`
    SELECT count(*) FILTER (WHERE status = 'PENDING')::int AS ready,
           count(*) FILTER (WHERE status = 'RUNNING')::int AS running,
           round(extract(epoch FROM (${at}::timestamp - min("availableAt")
             FILTER (WHERE status = 'PENDING'))) * 1000)::float8 AS "oldestReadyMs"
    FROM "BackgroundJob" WHERE queue = 'HEAVY'
      AND (status = 'RUNNING' OR (status = 'PENDING' AND "availableAt" <= ${at}))`;
  if (!queue) throw new Error('后台任务统计缺少合计');
  const activeWorkers = await tx.backgroundWorkerHeartbeat.count({
    where: { queue: 'HEAVY', lastSeenAt: { gte: new Date(at.getTime() - WORKER_HEARTBEAT_ACTIVE_WINDOW_MS) } },
  });
  return { since, activeWorkers, ...queue, byType, busiestMinutes: rows.filter(row => row.type === null).slice(0, 10) };
}

export async function readFactoryCapacity(tx: Tx, at: Date) {
  const dayKey = (date: Date) => 'ORDER:' + todayShanghai(date).replaceAll('-', '');
  const days = await tx.dailyDocumentSequence.findMany({
    where: { key: { gte: dayKey(new Date(at.getTime() - 29 * 86_400_000)), lte: dayKey(at) } },
    orderBy: { key: 'desc' }, select: { key: true, value: true },
  });
  const orderNumbers = days.filter(day => /^ORDER:\d{8}$/.test(day.key)).map(({ key, value }) => ({
    date: key.slice(6), used: value, remaining: MAX_DAILY_SEQUENCE - value,
  }));
  const months = [];
  let period = currentShanghaiMonth(at);
  for (let index = 0; index < 6; index++) {
    const counts = await tx.order.groupBy({
      by: ['submitterId'], where: monthlyBillCandidateWhere(undefined, period), _count: { _all: true },
    });
    months.push({
      period, sales: counts.length,
      candidates: counts.reduce((sum, row) => sum + row._count._all, 0),
      maxPerSales: counts.reduce((max, row) => Math.max(max, row._count._all), 0),
    });
    period = currentShanghaiMonth(new Date(agentBillPeriodRange(period).start.getTime() - 1));
  }
  return {
    observedAt: at, orderNumbers, months,
    reminders: await overdueReminderCounts(tx, at), heavy: await heavyLoad(tx, at),
  };
}

export async function auditFactoryCapacity(client: typeof import('../../lib/db').db) {
  return client.$transaction(async tx => {
    await tx.$executeRaw`SET TRANSACTION READ ONLY`;
    await tx.$executeRaw`SET LOCAL statement_timeout = '8s'`;
    return readFactoryCapacity(tx, await databaseNow(tx));
  }, { isolationLevel: 'RepeatableRead', maxWait: 5_000, timeout: 30_000 });
}

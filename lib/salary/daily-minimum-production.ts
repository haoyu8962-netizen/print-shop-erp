import type { Prisma } from '@/generated/prisma/client';
import { DAILY_MINIMUM } from './daily-minimum';
import { shanghaiDayRange } from './daily-common';

type NonPieceworkProduction = {
  workerId: string;
  worker: { displayName: string; username: string };
  orderId: string;
  label: string;
  completedQty: string;
} & ({ jobId: string; recordSource: string | null } | { progressReportId: string; recordSource: null });

/**
 * 本人当日已完成且未撤销的非计件生产（浮雕、激凸等）。这类工艺不产生提成行，
 * 只作为日薪保底的生产依据。撤销登记会清空任务的完成数量与生产日期。
 */
export async function listNonPieceworkProduction(tx: Pick<Prisma.TransactionClient, 'productionJob' | 'productionProgressReport'>,
  workDate: string, workerId?: string): Promise<NonPieceworkProduction[]> {
  if (workDate < DAILY_MINIMUM.effectiveFrom) return [];
  const { start, end } = shanghaiDayRange(workDate);
  const worker = { select: { displayName: true, username: true } } as const;
  const [jobs, reports] = await Promise.all([
    tx.productionJob.findMany({
      where: { operationId: null, status: 'COMPLETED', workDate: new Date(`${workDate}T00:00:00Z`), completedQty: { gt: 0 }, ...(workerId ? { workerId } : {}) },
      orderBy: { id: 'asc' },
      select: { id: true, orderId: true, label: true, completedQty: true, recordSource: true, workerId: true, worker },
    }),
    tx.productionProgressReport.findMany({
      where: { reportedAt: { gte: start, lt: end }, completedQty: { gt: 0 }, ...(workerId ? { reporterId: workerId } : {}) },
      orderBy: { id: 'asc' },
      select: { id: true, completedQty: true, reporterId: true, reporter: worker, progressStep: { select: { orderId: true, craftName: true } } },
    }),
  ]);
  return [
    ...jobs.map(job => ({ jobId: job.id, workerId: job.workerId, worker: job.worker, orderId: job.orderId, label: job.label,
      completedQty: job.completedQty!.toString(), recordSource: job.recordSource })),
    ...reports.map(report => ({ progressReportId: report.id, workerId: report.reporterId, worker: report.reporter, orderId: report.progressStep.orderId,
      label: report.progressStep.craftName, completedQty: report.completedQty.toString(), recordSource: null })),
  ];
}

/** 结算快照中的生产依据，不含人员资料。 */
export function nonPieceworkProductionEvidence(rows: readonly NonPieceworkProduction[]) {
  return rows.map(row => ({ ...('jobId' in row ? { jobId: row.jobId } : { progressReportId: row.progressReportId }),
    orderId: row.orderId, label: row.label, completedQty: row.completedQty, recordSource: row.recordSource }));
}

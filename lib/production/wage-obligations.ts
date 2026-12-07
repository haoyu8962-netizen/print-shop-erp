import 'server-only';
import type { Prisma } from '@/generated/prisma/client';

/** Queryable obligations, including people with no wage row yet. Callers authorize. */
export async function listProductionWageObligations(tx: Pick<Prisma.TransactionClient, 'productionJob' | 'productionWageSupplement'>, input: { workerId?: string; workDate?: Date }) {
  const date = input.workDate;
  const [jobs, supplements] = await Promise.all([tx.productionJob.findMany({ where: {
    ...(input.workerId ? { workerId: input.workerId } : {}),
    OR: [
      { status: 'REQUESTED', ...(date ? { workDate: date } : {}) },
      { factReview: { is: { status: { in: ['OPEN', 'CONFLICT', 'WAGES_DUE'] }, ...(date ? { periodStart: { lte: date }, periodEnd: { gte: date } } : {}) } } },
    ],
  }, orderBy: [{ workerId: 'asc' }, { createdAt: 'asc' }], select: {
    id: true, orderId: true, workOrderVersion: true, label: true, status: true, workerId: true, workerName: true,
    workDate: true, requestedQty: true, worker: { select: { username: true } },
    order: { select: { orderNo: true, customName: true } },
    factReview: { select: { status: true, periodStart: true, periodEnd: true } },
  } }),
  // 业主 2026-12-04 规则 4：已结算日补登或上调的提成待补发（协作者，或选项 A 下的生产师傅本人）。
  tx.productionWageSupplement.findMany({ where: { status: 'DUE', ...(input.workerId ? { workerId: input.workerId } : {}), ...(date ? { workDate: date } : {}) },
    orderBy: [{ workerId: 'asc' }, { createdAt: 'asc' }], select: {
      id: true, jobId: true, workerId: true, workDate: true, worker: { select: { displayName: true, username: true } },
      job: { select: { orderId: true, workOrderVersion: true, label: true, order: { select: { orderNo: true, customName: true } } } },
    } })]);
  const facts = jobs.map(job => ({ id: job.id, jobId: job.id, kind: 'FACT' as 'FACT' | 'SUPPLEMENT', orderId: job.orderId, version: job.workOrderVersion, label: job.label,
    orderName: job.order.customName || job.order.orderNo, workerId: job.workerId, workerName: job.workerName, username: job.worker.username,
    status: job.factReview?.status === 'WAGES_DUE' ? 'WAGES_DUE' : job.status === 'REQUESTED' ? 'REQUESTED' : 'REVIEW',
    workDate: job.workDate?.toISOString().slice(0, 10) ?? null,
    periodStart: job.factReview?.periodStart.toISOString().slice(0, 10) ?? null, periodEnd: job.factReview?.periodEnd.toISOString().slice(0, 10) ?? null,
    quantity: job.requestedQty?.toString() ?? null,
  }));
  const due = supplements.map(row => ({ id: `supplement:${row.id}`, jobId: row.jobId, kind: 'SUPPLEMENT' as 'FACT' | 'SUPPLEMENT', orderId: row.job.orderId, version: row.job.workOrderVersion,
    label: row.job.label, orderName: row.job.order.customName || row.job.order.orderNo, workerId: row.workerId, workerName: row.worker.displayName, username: row.worker.username,
    status: 'WAGES_DUE', workDate: row.workDate.toISOString().slice(0, 10), periodStart: null, periodEnd: null, quantity: null }));
  return [...facts, ...due].sort((a, b) => a.workerId.localeCompare(b.workerId));
}

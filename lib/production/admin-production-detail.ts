import 'server-only';
import type { ProductionJob } from '@/generated/prisma/client';
import { db } from '@/lib/db';
import { assertProductionAdmin, type ProductionActor } from './dispatch';
import { ProductionInputError } from './input-error';
import { listIncludedHistory } from './conflict-resolution';
import { findLaterQuantityRequest } from './production-scope';
import { readProductionRouting } from './routing';
import { productionTaskStyles } from './task-styles';
import { inspectOrderProductionReadinessInTx } from '@/lib/order/production-readiness';
import { correctedCollaboratorIds, settledAllocationBaseline } from '@/lib/salary/settled-day-allocation';

/** Panel-side baseline; a blocked or unknown baseline only hides the input, the command re-checks. */
function displayBaseline(input: Parameters<typeof settledAllocationBaseline>[0]): string | null {
  try { return settledAllocationBaseline(input); } catch { return null; }
}

/** 款式资料缺失时页面不作判断，由提交命令复核并说明原因。 */
function displayLaterRequest(...args: Parameters<typeof findLaterQuantityRequest<ProductionJob>>) {
  try {
    const request = findLaterQuantityRequest(...args);
    return request ? { id: request.id, version: request.workOrderVersion } : null;
  } catch (error) {
    if (error instanceof ProductionInputError) return null;
    throw error;
  }
}

/** Internal DTO stays behind administrator authorization, separate from sales detail. */
export async function getAdminProductionDetail(orderId: string, actor: ProductionActor) {
  return db.$transaction(async tx => {
    await assertProductionAdmin(tx, actor);
    const order = await tx.order.findUniqueOrThrow({ where: { id: orderId }, select: { status: true, workOrderVersion: true, simpleProduction: true, items: { select: { id: true, sequence: true, fig: true } } } });
    const jobs = await tx.productionJob.findMany({ where: { orderId }, orderBy: [{ workOrderVersion: 'desc' }, { createdAt: 'asc' }],
      include: { factReview: true, wages: { include: { worker: { select: { displayName: true } } } },
        wageSupplements: { orderBy: { createdAt: 'asc' }, include: { worker: { select: { displayName: true } } } } } });
    const workers = await tx.user.findMany({ where: { role: 'WORKER' }, select: { id: true, displayName: true }, orderBy: { displayName: 'asc' } });
    const workDates = [...new Set(jobs.flatMap(job => job.workDate ? [job.workDate.getTime()] : []))].map(time => new Date(time));
    const settlements = await tx.pieceworkSettlement.findMany({ where: { OR: [{ reporterId: { in: [...new Set(jobs.map(job => job.workerId))] } }, ...(workDates.length ? [{ workDate: { in: workDates } }] : [])] }, select: { reporterId: true, workDate: true } });
    const routing = (await readProductionRouting(tx, [orderId])).get(orderId);
    const pending = ['PENDING_FACTORY', 'SUBMITTED', 'CONFIRMED'].includes(order.status);
    const pendingReady = pending && (await inspectOrderProductionReadinessInTx(tx, orderId)).ready;
    const active = ['RELEASED', 'FOILING', 'PACKING'].includes(order.status);
    const legacyHistory = !order.simpleProduction && (await tx.productionOperation.count({ where: { orderId, OR: [{ reports: { some: {} } }, { workOrderProgress: { some: {} } }, { carriedCompletedQty: { gt: 0 } }, { carriedWorkOrderProgressQty: { gt: 0 } }] } })
      || await tx.productionProgressStep.count({ where: { orderId, OR: [{ reports: { some: {} } }, { carriedCompletedQty: { gt: 0 } }] } })
      || await tx.productionTask.count({ where: { orderItem: { orderId }, OR: [{ status: { in: ['IN_PROGRESS', 'COMPLETED'] } }, { completedQty: { gt: 0 } }, { pieceworkAmount: { gt: 0 } }] } }));
    const currentJobs = jobs.filter(job => job.workOrderVersion === order.workOrderVersion);
    const canAssign = routing?.kind === 'ASSIGN' && !legacyHistory && (pendingReady || (active && (!currentJobs.length || currentJobs.some(job => job.status === 'PENDING'))));
    return { order, workers, canAssign, jobs: jobs.map(job => ({ ...job,
      styles: productionTaskStyles(job.snapshot, order.items),
      historical: job.workOrderVersion !== order.workOrderVersion || ['CANCELLED', 'SHIPPED', 'SETTLED', 'FINISHED'].includes(order.status),
      settledWorkDates: settlements.filter(row => row.reporterId === job.workerId).map(row => row.workDate.toISOString().slice(0, 10)),
      ...settledAllocation(job, settlements),
      laterQuantityRequest: displayLaterRequest(job, jobs),
      includedHistory: listIncludedHistory(job.id, jobs),
      correctedWorkerIds: correctedCollaboratorIds(job),
    })) };
  });
}

/** 业主 2026-12-04 规则 4：本次生产日期上已锁定日结的人，与其已计提成基线。 */
function settledAllocation(job: { workerId: string; workDate: Date | null; factReview: { status: string; evidence: unknown } | null;
  wages: Array<{ workerId: string; workDate: Date; amount: { toString(): string } | null; settlementId: string | null; snapshot: unknown }>;
  wageSupplements: Array<{ workerId: string; workDate: Date; commissionAmount: { toString(): string } }> }, settlements: Array<{ reporterId: string; workDate: Date }>) {
  if (!job.workDate) return { lockedWorkerIds: [] as string[], settledBaselines: {} as Record<string, string | null>, ownerBaselineUnknown: false };
  const day = job.workDate.getTime();
  const lockedWorkerIds = settlements.filter(row => row.workDate.getTime() === day).map(row => row.reporterId);
  const participants = new Set([job.workerId, ...job.wages.filter(wage => wage.workDate.getTime() === day).map(wage => wage.workerId), ...job.wageSupplements.map(row => row.workerId)]);
  const settledBaselines: Record<string, string | null> = {};
  for (const workerId of participants) {
    if (!lockedWorkerIds.includes(workerId)) continue;
    const wage = job.wages.find(row => row.workerId === workerId && row.workDate.getTime() === day);
    settledBaselines[workerId] = displayBaseline({ wage: wage ? { amount: wage.amount?.toString() ?? null, settlementId: wage.settlementId, snapshot: wage.snapshot } : null,
      ownerReview: workerId === job.workerId ? job.factReview : null,
      priorSupplements: job.wageSupplements.filter(row => row.workerId === workerId && row.workDate.getTime() === day).map(row => row.commissionAmount.toString()) });
  }
  return { lockedWorkerIds, settledBaselines, ownerBaselineUnknown: lockedWorkerIds.includes(job.workerId) && settledBaselines[job.workerId] === null };
}

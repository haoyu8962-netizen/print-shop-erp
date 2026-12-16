import { ProductionInputError } from '@/lib/production/input-error';
import { productionScopesOverlap, type ProductionScope } from './production-scope';
import type { Prisma } from '@/generated/prisma/client';
import { currentDispatchTargets } from './dispatch-targets';
import { revisionProductionQuantities } from './revision-jobs';

type RecoveredSource = ProductionScope & { workOrderVersion: number; reviewId: string; legacy: boolean };

/**
 * Only verified unproduced successors can have their remaining demand corrected.
 * 返回无法自动扣减的旧数据核对编号：其新版已有生产或未核实，须由管理员核对，不影响本次处理。
 */
async function reconcileRecoveredProductionInTx(tx: Prisma.TransactionClient, orderId: string, sources: RecoveredSource[], actorId: string) {
  const skipped = new Set<string>();
  const sourceVersion = Math.min(...sources.map(source => source.workOrderVersion));
  const order = await tx.order.findUniqueOrThrow({ where: { id: orderId }, select: { workOrderVersion: true, status: true, kind: true } });
  if (order.workOrderVersion <= sourceVersion || !['RELEASED', 'FOILING', 'PACKING', 'ON_HOLD'].includes(order.status)) return skipped;
  const jobs = await tx.productionJob.findMany({ where: { orderId, workOrderVersion: order.workOrderVersion }, include: { factReview: true } });
  const history = await tx.productionJob.findMany({ where: { orderId, workOrderVersion: { lt: order.workOrderVersion } } });
  let targets: Awaited<ReturnType<typeof currentDispatchTargets>>['targets'] | undefined;
  for (const job of jobs) {
    // 只有更早版本的产量才会扣减当前任务；当前版本自己的恢复登记不是它的来源。
    const related = job.status === 'CANCELLED' ? [] : sources.filter(source => source.workOrderVersion < job.workOrderVersion && productionScopesOverlap(source, job));
    if (!related.length) continue;
    if (job.status !== 'PENDING' || job.factReview?.status !== 'UNPRODUCED' || job.factReview.jobRevision !== job.revision) {
      if (!related.every(source => source.legacy)) throw new ProductionInputError('后续生产已有事实或未核实，请先核对后续任务');
      for (const source of related) skipped.add(source.reviewId);
      continue;
    }
    targets ??= (await currentDispatchTargets(tx, orderId)).targets;
    const target = targets.find(row => row.key === job.sourceKey);
    if (!target) throw new ProductionInputError('后续生产资料不完整，请核对工单');
    const production = revisionProductionQuantities(target, history);
    const snapshot = job.snapshot as Prisma.JsonObject;
    const updated = await tx.productionJob.update({ where: { id: job.id }, data: {
      plannedQty: production.remaining.toString(), status: production.remaining.isZero() ? 'CARRIED' : 'PENDING',
      manualPricing: order.kind === 'REWORK' || history.some(previous => {
        const prior = previous.snapshot as { lane?: string; items?: Array<{ id: string }> };
        return previous.status === 'COMPLETED' && prior.lane === target.snapshot.lane && prior.items?.some(item => target.itemIds.includes(item.id));
      }),
      revision: { increment: 1 }, snapshot: { ...snapshot, productionQuantities: production.quantities,
        actualCarriedQuantities: production.actualQuantities, fulfilledQuantities: production.fulfilledQuantities, recoveredSourceVersion: sourceVersion },
    } });
    await tx.productionFactReview.update({ where: { id: job.factReview.id }, data: { jobRevision: updated.revision, revision: { increment: 1 } } });
    if (production.remaining.isZero()) {
      if (job.operationId) await tx.productionOperation.update({ where: { id: job.operationId }, data: { status: 'COMPLETED' } });
      if (job.progressStepId) await tx.productionProgressStep.update({ where: { id: job.progressStepId }, data: { status: 'COMPLETED' } });
    }
  }
  if (skipped.size < sources.length) await tx.orderLog.create({ data: { orderId, operatorId: actorId, action: 'PRODUCTION_RECOVERY_RECONCILED', changedFields: { sourceVersion, currentVersion: order.workOrderVersion } } });
  return skipped;
}

/** Closing the last unknown fact must also apply earlier recovered production. */
export async function reconcileResolvedHistoryInTx(tx: Prisma.TransactionClient, orderId: string, actorId: string) {
  if (await tx.productionFactReview.count({ where: { job: { orderId }, status: { in: ['OPEN', 'CONFLICT'] } } })) return;
  const recovered = await tx.productionFactReview.findMany({ where: { job: { orderId, status: 'COMPLETED', recordSource: 'HISTORICAL_REVIEW' } }, include: { job: { select: { workOrderVersion: true, sourceKey: true, snapshot: true } } } });
  // 较早据证关闭的待补工资只在原证据中保存该标志，外层没有时以原证据为准；其新版可能早已登记。
  const pending = recovered.flatMap(review => {
    const stored = review.evidence as Prisma.JsonObject;
    const legacy = stored.projectionPending === undefined;
    const flag = legacy ? (stored.originalEvidence as Prisma.JsonObject | undefined)?.projectionPending : stored.projectionPending;
    return flag === true ? [{ ...review, legacy }] : [];
  });
  if (!pending.length) return;
  const skipped = await reconcileRecoveredProductionInTx(tx, orderId, pending.map(({ id, job, legacy }) => ({ ...job, reviewId: id, legacy })), actorId);
  for (const review of pending) if (!skipped.has(review.id)) await tx.productionFactReview.update({ where: { id: review.id }, data: { evidence: { ...(review.evidence as Prisma.JsonObject), projectionPending: false }, revision: { increment: 1 } } });
}

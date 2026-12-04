import Decimal from 'decimal.js';
import type { Prisma } from '@/generated/prisma/client';
import { frozenPlannedLeaveExclusion, hasDailyMinimum, isPlannedCompletionSource, lateCommissionDifference, lateLeaveCommissionDifference } from './daily-minimum';
import { originalCommission } from './settled-day-allocation';

/**
 * Same-day commission added after the day was frozen: owner late registrations and
 * (业主 2026-12-04 规则 4) collaborator supplements. Null amounts stay unknown.
 */
async function lateCommissionEarlier(tx: Prisma.TransactionClient, input: { workerId: string; workDate: Date; excludeFactReviewJobId?: string }) {
  const [reviews, supplements] = await Promise.all([
    tx.productionFactReview.findMany({
      where: { job: { workerId: input.workerId, workDate: input.workDate }, ...(input.excludeFactReviewJobId ? { jobId: { not: input.excludeFactReviewJobId } } : {}),
        status: { in: ['WAGES_DUE', 'DISMISSED'] } }, select: { evidence: true, job: { select: { recordSource: true } } },
    }),
    tx.productionWageSupplement.findMany({ where: { workerId: input.workerId, workDate: input.workDate }, select: { commissionAmount: true, job: { select: { recordSource: true } } } }),
  ]);
  return [
    ...reviews.map(row => ({ amount: originalCommission(row.evidence), recordSource: row.job.recordSource })),
    ...supplements.map(row => ({ amount: row.commissionAmount.toFixed(2), recordSource: row.job.recordSource })),
  ];
}

/** Called under the worker identity + work-day locks, before storing this review or supplement. */
export async function lateDailyMinimumEvidence(tx: Prisma.TransactionClient, input: {
  workerId: string; workDate: Date; jobId?: string; recordSource: string | null; amount: string | null;
  settlement: { id: string; snapshot: Prisma.JsonValue; reportAmount: Decimal.Value; payableAmount: Decimal.Value };
}) {
  const leave = frozenPlannedLeaveExclusion(input.settlement.snapshot);
  if (!hasDailyMinimum(input.settlement.snapshot) && !leave) {
    // 保留原提成，供规则 4 求已结算基线。
    return { lateCommissionAmount: input.amount, expectedAmount: input.amount, paidAmount: '0', calculation: 'NO_DAILY_MINIMUM' };
  }
  const previous = await lateCommissionEarlier(tx, { workerId: input.workerId, workDate: input.workDate, excludeFactReviewJobId: input.jobId });
  const known = input.amount !== null && previous.every(row => row.amount !== null);
  const earlier = known ? previous.reduce<Decimal>((sum, row) => sum.plus(row.amount!), new Decimal(0)).toFixed(2) : null;
  const base = { lateCommissionAmount: input.amount, earlierLateCommission: earlier,
    frozenCommission: new Decimal(input.settlement.reportAmount).toFixed(2), frozenPayable: new Decimal(input.settlement.payableAmount).toFixed(2),
    paidAmount: '0', manualReviewRequired: !known };
  if (leave) {
    // 业主 2026-12-04 规则 2：冻结时未发保底；此前或本笔出现真实登记，保底才在补发中生效。
    const floorBefore = previous.some(row => !isPlannedCompletionSource(row.recordSource));
    const floorAfter = floorBefore || !isPlannedCompletionSource(input.recordSource);
    return { ...base, calculation: 'FULL_DAY_LEAVE_FLOOR_INCREMENT', floorBefore, floorAfter,
      expectedAmount: known ? lateLeaveCommissionDifference(input.settlement.reportAmount, earlier!, input.amount!, leave.amount, floorBefore, floorAfter) : null };
  }
  return { ...base, calculation: 'DAILY_MINIMUM_INCREMENT',
    expectedAmount: known ? lateCommissionDifference(input.settlement.reportAmount, input.settlement.payableAmount, earlier!, input.amount!) : null };
}

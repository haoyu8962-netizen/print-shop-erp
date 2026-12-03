import Decimal from 'decimal.js';
import type { Prisma } from '@/generated/prisma/client';
import { frozenPlannedLeaveExclusion, hasDailyMinimum, isPlannedCompletionSource, lateCommissionDifference, lateLeaveCommissionDifference } from './daily-minimum';

function originalCommission(value: Prisma.JsonValue): string | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  if (value.originalEvidence !== undefined) return originalCommission(value.originalEvidence);
  // New records preserve gross commission independently of the supplement.
  const amount = value.lateCommissionAmount;
  if (typeof amount !== 'string') return null;
  const parsed = new Decimal(amount);
  return parsed.isFinite() && !parsed.isNegative() ? parsed.toFixed(2) : null;
}

/** Called under the worker identity + work-day locks, before storing this review. */
export async function lateDailyMinimumEvidence(tx: Prisma.TransactionClient, input: {
  workerId: string; workDate: Date; jobId: string; recordSource: string | null; amount: string | null;
  settlement: { id: string; snapshot: Prisma.JsonValue; reportAmount: Decimal.Value; payableAmount: Decimal.Value };
}) {
  const leave = frozenPlannedLeaveExclusion(input.settlement.snapshot);
  if (!hasDailyMinimum(input.settlement.snapshot) && !leave) return { expectedAmount: input.amount, paidAmount: '0' };
  const previous = await tx.productionFactReview.findMany({
    where: { job: { workerId: input.workerId, workDate: input.workDate }, jobId: { not: input.jobId },
      status: { in: ['WAGES_DUE', 'DISMISSED'] } }, select: { evidence: true, job: { select: { recordSource: true } } },
  });
  const amounts = previous.map(row => originalCommission(row.evidence));
  const known = input.amount !== null && amounts.every(amount => amount !== null);
  const earlier = known ? amounts.reduce<Decimal>((sum, amount) => sum.plus(amount!), new Decimal(0)).toFixed(2) : null;
  const base = { lateCommissionAmount: input.amount, earlierLateCommission: earlier,
    frozenCommission: new Decimal(input.settlement.reportAmount).toFixed(2), frozenPayable: new Decimal(input.settlement.payableAmount).toFixed(2),
    paidAmount: '0', manualReviewRequired: !known };
  if (leave) {
    // 业主 2026-12-04 规则 2：冻结时未发保底；此前或本笔出现真实登记，保底才在补发中生效。
    const floorBefore = previous.some(row => !isPlannedCompletionSource(row.job.recordSource));
    const floorAfter = floorBefore || !isPlannedCompletionSource(input.recordSource);
    return { ...base, calculation: 'FULL_DAY_LEAVE_FLOOR_INCREMENT', floorBefore, floorAfter,
      expectedAmount: known ? lateLeaveCommissionDifference(input.settlement.reportAmount, earlier!, input.amount!, leave.amount, floorBefore, floorAfter) : null };
  }
  return { ...base, calculation: 'DAILY_MINIMUM_INCREMENT',
    expectedAmount: known ? lateCommissionDifference(input.settlement.reportAmount, input.settlement.payableAmount, earlier!, input.amount!) : null };
}

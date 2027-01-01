import Decimal from 'decimal.js';
import { ProductionInputError } from '@/lib/production/input-error';
import { isCorrectedWage } from './daily-minimum';

/** Gross commission frozen in a late-registration review; null when unknown (never treated as zero). */
export function originalCommission(value: unknown): string | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (record.originalEvidence !== undefined) return originalCommission(record.originalEvidence);
  // New records preserve gross commission independently of the supplement.
  // 无日薪保底的旧证据只有 { expectedAmount, paidAmount }：补发额即原提成。带计算口径或提成字段的证据不回落。
  const legacy = !('lateCommissionAmount' in record) && !('calculation' in record);
  const amount = legacy ? record.expectedAmount : record.lateCommissionAmount;
  if (typeof amount !== 'string') return null;
  const parsed = new Decimal(amount);
  return parsed.isFinite() && !parsed.isNegative() ? parsed.toFixed(2) : null;
}

/**
 * 已结算原日补登记的负责人提成只冻结在核对记录里，没有工资行；核算工单提成时按此补计。
 * undefined = 没有这样的提成，或负责人已有工资行（以工资行为准）；null = 提成未知，不按 0 处理。
 * 误登记更正后留下的 0 元工资行不代表补登记的提成。
 */
export function lateRegisteredOwnerCommission(
  review: { status: string; evidence: unknown } | null,
  job: { workerId: string; workDate: Date | null; wages: readonly { workerId: string; workDate: Date; snapshot: unknown }[] },
): string | null | undefined {
  if (!review || !['WAGES_DUE', 'DISMISSED'].includes(review.status)) return undefined;
  if (job.wages.some(wage => wage.workerId === job.workerId && wage.workDate.getTime() === job.workDate?.getTime() && !isCorrectedWage(wage.snapshot))) return undefined;
  return originalCommission(review.evidence);
}

/**
 * 业主 2026-12-04 规则 4：锁定日参与人已计提成基线（已结算工资或负责人补登提成，加此前补发）。
 * null = 原补登提成未知，调用方拒绝继续，不按 0 处理。
 */
export function settledAllocationBaseline(input: {
  wage: { amount: Decimal.Value | null; settlementId: string | null; snapshot: unknown } | null;
  ownerReview: { status: string; evidence: unknown } | null;
  priorSupplements: readonly Decimal.Value[];
}): string | null {
  if (input.wage && (!input.wage.settlementId || input.wage.amount === null)) throw new ProductionInputError('提成已调整或结算，请刷新后核对');
  const lateRegistered = !!input.ownerReview && ['WAGES_DUE', 'DISMISSED'].includes(input.ownerReview.status);
  let base: Decimal;
  // 误登记更正后的 0 元工资行以 0 为基线；同日另有负责人补登记时，基线是补登记的提成。
  if (input.wage && !(lateRegistered && isCorrectedWage(input.wage.snapshot))) {
    base = new Decimal(input.wage.amount!.toString());
  } else if (input.ownerReview && ['OPEN', 'CONFLICT'].includes(input.ownerReview.status)) {
    throw new ProductionInputError('历史生产待核对，请先核对后再登记提成');
  } else if (input.ownerReview && lateRegistered) {
    const commission = originalCommission(input.ownerReview.evidence);
    if (commission === null) return null;
    base = new Decimal(commission);
  } else base = new Decimal(0);
  return input.priorSupplements.reduce<Decimal>((sum, amount) => sum.plus(amount.toString()), base).toFixed(2);
}

/**
 * 登记已更正为未实际生产、尚未确认重新参加的协作人员，不属于本次参与人。
 * 负责人能核定提成时已重新登记；已有待补发的人员此前已确认参加。
 */
export function correctedCollaboratorIds(job: { workerId: string; workDate: Date | null;
  wages: readonly { workerId: string; workDate: Date; snapshot: unknown }[]; wageSupplements: readonly { workerId: string; workDate: Date }[] }): string[] {
  const sameDay = (row: { workDate: Date }) => row.workDate.getTime() === job.workDate?.getTime();
  return job.wages.filter(wage => sameDay(wage) && wage.workerId !== job.workerId && isCorrectedWage(wage.snapshot)
    && !job.wageSupplements.some(row => sameDay(row) && row.workerId === wage.workerId)).map(wage => wage.workerId);
}

export function settledAllocationIncrease(baseline: Decimal.Value, target: Decimal.Value): string | null {
  const difference = new Decimal(target.toString()).minus(baseline.toString());
  if (difference.isNegative()) throw new ProductionInputError('该日工资已结算，只能增加提成，不能减少已结算金额');
  return difference.isZero() ? null : difference.toFixed(2);
}

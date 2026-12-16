import Decimal from 'decimal.js';

// Versioned business decision, effective on Shanghai work dates. Never change
// this version retrospectively; frozen settlements keep their own snapshot.
export const DAILY_MINIMUM = { version: 1, effectiveFrom: '2026-10-06', amount: '100.00' } as const;

/** Reversed/mistaken registrations alone are not proof of a worked day. */
export function hasMinimumProduction(reports: readonly { operation: { id: string }; reportedCompletedQty: Decimal.Value }[],
  wages: readonly { snapshot?: unknown; job: { workDate: Date | null; completedQty: Decimal.Value | null } }[], workDate: string): boolean {
  const quantities = new Map<string, Decimal>();
  for (const report of reports) quantities.set(report.operation.id, (quantities.get(report.operation.id) ?? new Decimal(0)).plus(report.reportedCompletedQty));
  return [...quantities.values()].some(quantity => quantity.gt(0)) || wages.some(wage =>
    !isCorrectedWage(wage.snapshot) && wage.job.workDate?.toISOString().slice(0, 10) === workDate && new Decimal(wage.job.completedQty ?? 0).gt(0));
}

export function isCorrectedWage(snapshot: unknown): boolean {
  if (!snapshot || typeof snapshot !== 'object' || !('correction' in snapshot)) return false;
  const correction = snapshot.correction;
  return !!correction && typeof correction === 'object' && 'notActuallyProduced' in correction && correction.notActuallyProduced === true;
}

export function dailyMinimumPay(commission: Decimal.Value, workDate: string, eligible: boolean) {
  const amount = new Decimal(commission);
  if (!amount.isFinite() || amount.isNegative() || amount.decimalPlaces() > 2) throw new Error('当日提成金额无效');
  const applies = workDate >= DAILY_MINIMUM.effectiveFrom && eligible;
  const payable = applies ? Decimal.max(amount, DAILY_MINIMUM.amount) : amount;
  return { reportAmount: amount.toFixed(2), adjustmentAmount: payable.minus(amount).toFixed(2), payableAmount: payable.toFixed(2), applies };
}

export function hasDailyMinimum(snapshot: unknown): boolean {
  if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) return false;
  const rule = (snapshot as Record<string, unknown>).dailyMinimum;
  return !!rule && typeof rule === 'object' && !Array.isArray(rule) && (rule as Record<string, unknown>).applies === true;
}

export function settlementAdjustmentLabel(snapshot: unknown): string {
  return hasDailyMinimum(snapshot) ? '日薪补足' : '调整';
}

/** A late completion consumes the frozen floor before creating extra wages. */
export function lateCommissionDifference(baseCommission: Decimal.Value, frozenPayable: Decimal.Value, earlierLateCommission: Decimal.Value, commission: Decimal.Value): string {
  const before = new Decimal(baseCommission).plus(earlierLateCommission);
  return Decimal.max(before.plus(commission), frozenPayable).minus(Decimal.max(before, frozenPayable)).toFixed(2);
}

// 业主 2026-12-04 规则 2：全天请假当天，生产只来自管理员代登记（批量按计划完成 / 确认发货）时
// 不发日薪保底，提成照常结算。独立版本化，冻结进结算快照，绝不追溯修改。
export const PLANNED_LEAVE_EXCLUSION = { version: 1, effectiveFrom: '2026-12-04', code: 'FULL_DAY_LEAVE_PLANNED_COMPLETION_ONLY' } as const;

export function isPlannedCompletionSource(source: string | null | undefined): boolean {
  return source === 'ADMIN_BATCH' || source === 'SHIPMENT_AUTO';
}

type MinimumReport = { operation: { id: string }; reportedCompletedQty: Decimal.Value };
type SourcedWage = { id: string; snapshot?: unknown; job: { workDate: Date | null; completedQty: Decimal.Value | null; recordSource: string | null } };
type NonPieceworkJob = { jobId: string; recordSource: string | null };
/** 旧进度报工没有任务编号，也没有代登记来源。 */
type NonPieceworkReport = { jobId?: undefined; recordSource: null };

/**
 * 锁定与预览共用；排除结论与被排除的工资行、非计件任务一并冻结进快照。
 * production 是本人当日未撤销且数量大于 0 的非计件生产（listNonPieceworkProduction）。
 */
export function dailyMinimumEligibility(input: { workDate: string; hasWorkAttendance: boolean; fullDayLeave: boolean;
  reports: readonly MinimumReport[]; wages: readonly SourcedWage[]; production: readonly (NonPieceworkJob | NonPieceworkReport)[] }) {
  const none = { exclusion: null, excludedWageIds: [] as string[], excludedJobIds: [] as string[] };
  if (input.workDate < DAILY_MINIMUM.effectiveFrom) return { eligible: false, ...none };
  if (input.hasWorkAttendance) return { eligible: true, ...none };
  if (!input.fullDayLeave || input.workDate < PLANNED_LEAVE_EXCLUSION.effectiveFrom)
    return { eligible: input.production.length > 0 || hasMinimumProduction(input.reports, input.wages, input.workDate), ...none };
  const planned = input.wages.filter(wage => isPlannedCompletionSource(wage.job.recordSource));
  const plannedProduction = input.production.filter((row): row is NonPieceworkJob => isPlannedCompletionSource(row.recordSource));
  if (plannedProduction.length < input.production.length
    || hasMinimumProduction(input.reports, input.wages.filter(wage => !isPlannedCompletionSource(wage.job.recordSource)), input.workDate))
    return { eligible: true, ...none };
  return plannedProduction.length > 0 || hasMinimumProduction([], planned, input.workDate)
    ? { eligible: false, exclusion: PLANNED_LEAVE_EXCLUSION.code, excludedWageIds: planned.map(wage => wage.id), excludedJobIds: plannedProduction.map(row => row.jobId) }
    : { eligible: false, ...none };
}

/** 冻结快照中规则 2 的排除证据；保底金额只信快照自身。 */
export function frozenPlannedLeaveExclusion(snapshot: unknown): { amount: string } | null {
  if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) return null;
  const rule = (snapshot as Record<string, unknown>).dailyMinimum;
  if (!rule || typeof rule !== 'object' || Array.isArray(rule)) return null;
  const frozen = rule as Record<string, unknown>;
  return frozen.exclusion === PLANNED_LEAVE_EXCLUSION.code && typeof frozen.amount === 'string' ? { amount: frozen.amount } : null;
}

/** 规则 2 冻结日的补登记：只有真实登记才让保底生效，差额按前后应发之差计算。 */
export function lateLeaveCommissionDifference(baseCommission: Decimal.Value, earlierLateCommission: Decimal.Value, commission: Decimal.Value,
  floor: Decimal.Value, floorBefore: boolean, floorAfter: boolean): string {
  const before = new Decimal(baseCommission).plus(earlierLateCommission);
  const after = before.plus(commission);
  const due = (value: Decimal, applies: boolean) => (applies ? Decimal.max(value, floor) : value);
  return due(after, floorAfter).minus(due(before, floorBefore)).toFixed(2);
}

export function settlementMinimumNote(snapshot: unknown): string | null {
  return frozenPlannedLeaveExclusion(snapshot) ? '当天全天请假，代登记只计提成、不计日薪保底' : null;
}

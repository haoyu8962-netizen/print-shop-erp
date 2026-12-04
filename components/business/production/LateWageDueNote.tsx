import { formatMoney } from '@/lib/dashboard/format';

type LateWageEvidence = { calculation?: string; lateCommissionAmount?: string | null; expectedAmount?: string | null };

const PENDING = '待核定';
const amountOrPending = (value: string | null | undefined) => value == null ? PENDING : formatMoney(value);

/**
 * 原日工资已结算后补登记的金额说明（ProductionFactReview WAGES_DUE）。三类口径：
 * 日薪保底抵扣、业主 2026-12-04 规则 2 全天请假冻结日、无日薪保底日。未知金额显示待核定，不按 0 处理。
 */
export function LateWageDueNote({ evidence }: { evidence: unknown }) {
  const row = (evidence && typeof evidence === 'object' ? evidence : {}) as LateWageEvidence;
  const commission = `本笔提成 ${amountOrPending(row.lateCommissionAmount)}`;
  const due = row.expectedAmount == null ? `${PENDING}，请先核对同日补登记提成` : formatMoney(row.expectedAmount);
  const basis = row.calculation === 'DAILY_MINIMUM_INCREMENT' ? `抵扣原日保底后，本笔应补 ${due}`
    : row.calculation === 'FULL_DAY_LEAVE_FLOOR_INCREMENT' ? `该日全天请假，冻结时未计日薪保底，出现真实登记后保底才生效；按此核算，本笔应补 ${due}`
    : row.calculation === 'NO_DAILY_MINIMUM' ? `该日不适用日薪保底，本笔应补 ${due}`
    : null;
  if (!basis) return null;
  return <p className="text-sm">{commission}；{basis}。补发为 0 元时仍须核对后关闭义务。</p>;
}

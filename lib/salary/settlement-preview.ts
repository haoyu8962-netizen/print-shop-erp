import { createHash } from 'node:crypto';
import Decimal from 'decimal.js';
import { isCorrectedWage } from './daily-minimum';
import { nonPieceworkProductionEvidence } from './daily-minimum-production';

/** 管理员在确认框中核对过的应发金额和依据。 */
export type SettlementPreview = { basis: string; payableAmount: string };

/**
 * 一位师傅当日结算所依据的报工、提成、考勤和应发金额的摘要。
 * 列表与锁定使用同一算法，依据有任何变化时摘要不同，与读取顺序无关。
 */
export function settlementPreviewBasis(input: {
  reports: readonly { id: string; amount: Decimal.Value; reversedBy: { id: string } | null }[];
  wages: readonly { id: string; amount: Decimal.Value | null; snapshot: unknown; job: { workDate: Date | null; completedQty: Decimal.Value | null; recordSource: string | null } }[];
  attendance: readonly { id: string; workUnits: Decimal.Value }[];
  leave: readonly { id: string; leaveUnits: Decimal.Value }[];
  production: Parameters<typeof nonPieceworkProductionEvidence>[0];
  payableAmount: string;
}): string {
  const sorted = (rows: unknown[]) => rows.map((row) => JSON.stringify(row)).sort();
  return createHash('sha256').update(JSON.stringify([
    sorted(input.reports.map((row) => [row.id, new Decimal(row.amount).toFixed(2), row.reversedBy?.id ?? null])),
    sorted(input.wages.map((row) => [row.id, row.amount === null ? null : new Decimal(row.amount).toFixed(2), isCorrectedWage(row.snapshot),
      row.job.workDate?.toISOString() ?? null, row.job.completedQty === null ? null : new Decimal(row.job.completedQty).toString(), row.job.recordSource])),
    sorted(input.attendance.map((row) => [row.id, new Decimal(row.workUnits).toString()])),
    sorted(input.leave.map((row) => [row.id, new Decimal(row.leaveUnits).toString()])),
    sorted(nonPieceworkProductionEvidence(input.production)),
    input.payableAmount,
  ])).digest('hex');
}

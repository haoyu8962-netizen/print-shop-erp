import { ProductionReportEntryType } from '../../generated/prisma/enums';
import { db } from '../db';
import { formatDateInputShanghai } from '../format/dates';
import { datedReportIdempotencyKey, reportIdempotencyKey, type ReportRequest } from './report-idempotency';

/**
 * 报工页默认批次号：本人在该工序 / 无计件进度步骤上已落库的报工条数。
 *
 * 页面把它固定进地址栏（`?reportBatch=N`），所以刷新同一地址仍沿用同一批次、重提被去重；
 * 报成功后重新扫码、从列表进入或点“再报一批”，条数已加一，得到新的批次，同量的第二批照常入账。
 * 按推导批次写入的报工，写入后条数必然大于该批次号，所以之后推导出的批次不会与已入账的批次相撞。
 */
export async function defaultReportBatch(
  kind: 'operation' | 'progress',
  targetId: string,
  reporterId: string,
): Promise<number> {
  return kind === 'operation'
    ? db.productionReport.count({
        where: { operationId: targetId, reporterId, entryType: ProductionReportEntryType.REPORT },
      })
    : db.productionProgressReport.count({ where: { progressStepId: targetId, reporterId } });
}

const DAY_MS = 86_400_000;

/**
 * 本次报工写入时使用的标识。同一批已按旧版本的含日期标识记录过时沿用原标识，
 * 使升级前的报工在升级后重试仍被识别为同一批；其余一律用不含日期的标识。
 */
export async function resolveReportIdempotencyKey(input: ReportRequest): Promise<string> {
  const key = reportIdempotencyKey(input);
  if (!input.key.startsWith('batch:')) return key;
  const { targetId, reporterId, completedQty, defectQty, reworkQty } = input;
  const select = { idempotencyKey: true, reportedAt: true } as const;
  const reports = input.kind === 'operation'
    ? await db.productionReport.findMany({
        where: { operationId: targetId, reporterId, entryType: ProductionReportEntryType.REPORT, reportedCompletedQty: completedQty, defectQty, reworkQty }, select,
      })
    : await db.productionProgressReport.findMany({ where: { progressStepId: targetId, reporterId, completedQty, defectQty, reworkQty }, select });
  // 请求日期与写入日期可能差一天：请求在午夜前提交、过了午夜才写入。
  const dated = reports.find(report => [report.reportedAt, new Date(report.reportedAt.getTime() - DAY_MS)]
    .some(at => datedReportIdempotencyKey(input, formatDateInputShanghai(at)) === report.idempotencyKey));
  return dated?.idempotencyKey ?? key;
}

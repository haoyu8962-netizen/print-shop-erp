import { createHash } from 'node:crypto';

export type ReportRequest = {
  key: string; kind: 'operation' | 'progress'; targetId: string; reporterId: string;
  completedQty: number; defectQty: number; reworkQty: number;
  workOrderProgressQuantity?: number;
};

function batchFacts(input: ReportRequest) {
  return { batch: Number(input.key.slice(6)), facts: [input.kind, input.targetId, input.reporterId, input.completedQty,
    input.defectQty, input.reworkQty, input.workOrderProgressQuantity ?? null] };
}

const hashed = (facts: unknown[]) => `report:${createHash('sha256').update(JSON.stringify(facts)).digest('hex')}`;

/**
 * Legacy request keys remain valid; the scanner uses a refresh-stable batch scope.
 * 批次由页面首次进入时固定，标识不含日期：跨过午夜重试仍是同一批，记账日期由写入时的数据库时钟决定。
 */
export function reportIdempotencyKey(input: ReportRequest): string {
  if (!input.key.startsWith('batch:')) return input.key;
  if (!/^batch:(0|[1-9]\d{0,8})$/.test(input.key)) throw new Error('Invalid report batch');
  const { facts, batch } = batchFacts(input);
  return hashed([...facts, batch]);
}

/** 旧版本写入的批次标识，事实中含请求当天的上海日期（YYYY-MM-DD）。 */
export function datedReportIdempotencyKey(input: ReportRequest, date: string): string {
  const { facts, batch } = batchFacts(input);
  return hashed([...facts, date, batch]);
}

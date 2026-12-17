import type { BatchPrintIssue } from '@/lib/order/batch-print-contract';
import type { RenderedPrintOutcome } from '@/lib/order/print-jobs';

export type OrderPrintRecordResult =
  | { status: 'success'; outcome: RenderedPrintOutcome }
  | { status: 'error'; message: string };

export type BatchPrintRecordResult =
  | { status: 'success'; marked: number }
  // issues：逐单的失败位置（文件中第几张）与原因。
  | { status: 'error'; message: string; issues?: BatchPrintIssue[] };

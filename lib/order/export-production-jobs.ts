import Decimal from 'decimal.js';
import type { Prisma } from '../../generated/prisma/client';
import { xlsxDecimal, type XlsxCellValue } from '../export/xlsx';
import { formatDateTimeShanghai } from '../format/dates';
import { lateRegisteredOwnerCommission } from '../salary/settled-day-allocation';

const JOB_STATUS_LABELS: Record<string, string> = {
  PENDING: '待生产',
  REQUESTED: '数量待审批',
  COMPLETED: '已完工',
  CANCELLED: '已取消',
  // 改单后沿用旧版本已完成的数量，本版本没有新增生产；与打印工单的说明一致。
  CARRIED: '沿用已产，无新增生产',
};

function snapshotItemIds(snapshot: Prisma.JsonValue): string[] {
  if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) return [];
  const items = (snapshot as Prisma.JsonObject).items;
  if (!Array.isArray(items)) return [];
  return items.flatMap((item) => item && typeof item === 'object' && !Array.isArray(item) && typeof item.id === 'string' ? [item.id] : []);
}

const wageSelect = {
  workerId: true, workDate: true,
  wages: { select: { workerId: true, workDate: true, amount: true, snapshot: true } },
  wageSupplements: { select: { commissionAmount: true } },
  factReview: { select: { status: true, evidence: true } },
} satisfies Prisma.ProductionJobSelect;

/**
 * 与经营分析的人工成本口径一致（业主 2026-12-04 规则 4）：工资行、锁定日上调的提成，
 * 以及锁定后补登记的负责人提成，补付关闭后仍计入。任何一笔未知或没有提成记录时留空。
 */
function wageTotal(job: Prisma.ProductionJobGetPayload<{ select: typeof wageSelect }>) {
  const late = lateRegisteredOwnerCommission(job.factReview, job);
  const amounts = [
    ...job.wages.map((wage) => wage.amount),
    ...job.wageSupplements.map((row) => row.commissionAmount),
    ...(late === undefined ? [] : [late]),
  ];
  if (amounts.length === 0 || amounts.some((amount) => amount === null)) return null;
  return xlsxDecimal(amounts.reduce<Decimal>((sum, amount) => sum.plus(amount!.toString()), new Decimal(0)).toFixed(2));
}

/**
 * 单人派工的生产任务（ProductionJob），与“生产任务”表的列对应，每个任务一行。
 * 当前工单版本的任务全部列出；改单前的版本只列已完工的，它们是已经发生的生产，
 * 其余已由新版本任务接替。多款合做的任务把款式序号和名称合在一格，不按款重复。
 */
export async function loadProductionJobCells(
  tx: Prisma.TransactionClient,
  orderIds: readonly string[],
): Promise<Map<string, XlsxCellValue[][]>> {
  const [orders, items, jobs] = await Promise.all([
    tx.order.findMany({ where: { id: { in: [...orderIds] } }, select: { id: true, workOrderVersion: true } }),
    tx.orderItem.findMany({ where: { orderId: { in: [...orderIds] } }, select: { id: true, sequence: true, name: true } }),
    tx.productionJob.findMany({
      where: { orderId: { in: [...orderIds] } },
      select: {
        orderId: true, workOrderVersion: true, label: true, workerName: true, status: true, plannedQty: true,
        completedQty: true, completedAt: true, requestReason: true, snapshot: true, ...wageSelect,
      },
      orderBy: [{ workOrderVersion: 'asc' }, { createdAt: 'asc' }, { id: 'asc' }],
    }),
  ]);
  const versions = new Map(orders.map((order) => [order.id, order.workOrderVersion]));
  const itemById = new Map(items.map((item) => [item.id, item]));
  const result = new Map<string, XlsxCellValue[][]>();
  for (const job of jobs) {
    if (job.workOrderVersion !== versions.get(job.orderId) && job.status !== 'COMPLETED') continue;
    const styles = snapshotItemIds(job.snapshot)
      .flatMap((id) => itemById.get(id) ?? [])
      .sort((left, right) => left.sequence - right.sequence);
    const cells: XlsxCellValue[] = [
      styles.map((item) => item.sequence).join('、') || null,
      styles.map((item) => item.name).join('、') || null,
      job.label,
      job.workerName,
      null,
      null,
      JOB_STATUS_LABELS[job.status] ?? job.status,
      xlsxDecimal(job.plannedQty.toString()),
      null,
      null,
      job.completedQty === null ? null : xlsxDecimal(job.completedQty.toString()),
      null,
      null,
      wageTotal(job),
      null,
      job.completedAt ? formatDateTimeShanghai(job.completedAt) : null,
      job.requestReason,
      '单人派工',
      job.workOrderVersion,
    ];
    result.set(job.orderId, [...(result.get(job.orderId) ?? []), cells]);
  }
  return result;
}

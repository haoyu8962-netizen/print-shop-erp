import Decimal from 'decimal.js';
import { OrderChangeRequestError } from './change-request-error';
import { orderItemMessageLabel } from './item-label';

export type ProducedItem = { orderItemId: string; producedQty: number };

/** 逐款已产数量的来源：生产登记、管理员清点，或只有合计时按计划数量推算。 */
export type ProducedAllocationBasis = 'RECORDED' | 'COUNTED' | 'ESTIMATED';

type AllocationItem = { id: string; sequence: number; name: string; specification?: string | null; quantity: number };

/** Deterministic largest-remainder allocation for the aggregate producedQty. */
export function allocateCancellationProducedQuantity(
  items: readonly { id: string; sequence: number; quantity: number }[],
  producedQty: number,
): ProducedItem[] {
  const totalQty = items.reduce((sum, item) => sum + item.quantity, 0);
  if (
    totalQty < 1 ||
    !Number.isSafeInteger(producedQty) ||
    producedQty < 0 ||
    producedQty > totalQty
  ) {
    throw new OrderChangeRequestError('已产数量不能超过工单总数量');
  }
  const rows = items.map((item) => {
    const exact = new Decimal(producedQty).mul(item.quantity).div(totalQty);
    const base = exact.floor().toNumber();
    return { item, base, remainder: exact.minus(base) };
  });
  let remaining = producedQty - rows.reduce((sum, row) => sum + row.base, 0);
  rows.sort(
    (left, right) =>
      right.remainder.comparedTo(left.remainder) ||
      left.item.sequence - right.item.sequence ||
      left.item.id.localeCompare(right.item.id),
  );
  for (const row of rows) {
    if (remaining < 1) break;
    if (row.base < row.item.quantity) {
      row.base += 1;
      remaining -= 1;
    }
  }
  return rows
    .sort(
      (left, right) =>
        left.item.sequence - right.item.sequence ||
        left.item.id.localeCompare(right.item.id),
    )
    .map((row) => ({ orderItemId: row.item.id, producedQty: row.base }));
}

/**
 * 旧扫码工单中只含一款的加工工序，其件数进度就是该款的已产数量下限；
 * 几款合并的工序只有合计，不能归到某一款。
 */
export function scannedMinimumByItem(input: {
  items: readonly { id: string; quantity: number }[];
  workOrderVersion: number;
  operations: readonly { id: string; workOrderVersion: number; operationType: string; carriedWorkOrderProgressQty: Decimal.Value | null; sources?: readonly { orderItemId: string | null }[] }[];
  progress: readonly { workOrderVersion: number; operationId?: string; workOrderProgressQuantity: Decimal.Value }[];
}): Map<string, Decimal> {
  const minimums = new Map<string, Decimal>();
  for (const operation of input.operations) {
    const itemId = operation.sources?.length === 1 ? operation.sources[0]!.orderItemId : null;
    const item = input.items.find((row) => row.id === itemId);
    if (!item || operation.workOrderVersion !== input.workOrderVersion || operation.operationType === 'PACKING') continue;
    const recorded = input.progress
      .filter((row) => row.operationId === operation.id && row.workOrderVersion === input.workOrderVersion)
      .reduce((sum, row) => sum.plus(row.workOrderProgressQuantity), new Decimal(operation.carriedWorkOrderProgressQty ?? 0));
    const minimum = Decimal.min(recorded.floor(), item.quantity);
    if (minimum.gt(0)) minimums.set(item.id, Decimal.max(minimum, minimums.get(item.id) ?? 0));
  }
  return minimums;
}

/** 取消结算按款分配已产数量；已逐款核定的数量是每款的下限。 */
export function resolveCancellationAllocation(input: {
  items: readonly AllocationItem[];
  minimums: ReadonlyMap<string, Decimal>;
  producedQty: number;
  producedItems?: readonly ProducedItem[];
}): { allocation: ProducedItem[]; basis: ProducedAllocationBasis } {
  const { items, minimums, producedQty, producedItems } = input;
  const minimumOf = (id: string) => minimums.get(id) ?? new Decimal(0);
  if ([...minimums].some(([id, qty]) => !items.some((item) => item.id === id && qty.lte(item.quantity)))) {
    throw new OrderChangeRequestError('历史实际生产超出当前款式数量，请核对取消结算，原生产工资保持不变');
  }
  const minimumTotal = [...minimums.values()].reduce((sum, qty) => sum.plus(qty), new Decimal(0));
  const additional = new Decimal(producedQty).minus(minimumTotal);
  if (additional.isNegative()) throw new OrderChangeRequestError('已产数量少于已核定的实际生产');

  const capacities = items.map((item) => ({ ...item, quantity: new Decimal(item.quantity).minus(minimumOf(item.id)).toNumber() }));
  const remainder = additional.isZero() ? [] : allocateCancellationProducedQuantity(capacities, additional.toNumber());
  const derived = items.map((item) => ({ orderItemId: item.id,
    producedQty: minimumOf(item.id).plus(remainder.find((row) => row.orderItemId === item.id)?.producedQty ?? 0).toNumber() }));
  // 没有剩余数量、剩余数量只能归到一款或全部完成时，逐款数量已经确定。
  const certain = additional.isZero() || capacities.filter((item) => item.quantity > 0).length === 1 ||
    producedQty === items.reduce((sum, item) => sum + item.quantity, 0);

  if (!producedItems) return { allocation: derived, basis: certain ? 'RECORDED' : 'ESTIMATED' };
  const counted = new Map(producedItems.map((row) => [row.orderItemId, row.producedQty]));
  if (counted.size !== producedItems.length || counted.size !== items.length || items.some((item) => !counted.has(item.id))) {
    throw new OrderChangeRequestError('请填写每一款的已产数量');
  }
  for (const item of items) {
    const quantity = counted.get(item.id)!;
    const minimum = minimumOf(item.id);
    if (!Number.isSafeInteger(quantity) || minimum.gt(quantity) || quantity < 0 || quantity > item.quantity) {
      throw new OrderChangeRequestError(`${orderItemMessageLabel(item)}的已产数量须在 ${minimum.toString()}–${item.quantity} 个之间`);
    }
  }
  const total = [...counted.values()].reduce((sum, quantity) => sum + quantity, 0);
  if (total !== producedQty) {
    throw new OrderChangeRequestError(`逐款已产数量合计 ${total} 个，须与已产数量 ${producedQty} 个一致`);
  }
  return { allocation: items.map((item) => ({ orderItemId: item.id, producedQty: counted.get(item.id)! })), basis: certain ? 'RECORDED' : 'COUNTED' };
}

import Decimal from 'decimal.js';

type StageOperation = {
  workOrderVersion: number;
  operationType: string;
  carriedWorkOrderProgressQty: { toString(): string };
  sources: ReadonlyArray<{ orderItem: { quantity: number } | null }>;
};

/** 当前版本承接自上一版本的烫金与包装件数。 */
export function carriedStageProgress(workOrderVersion: number, operations: readonly StageOperation[]) {
  const totals = { foiling: new Decimal(0), packing: new Decimal(0) };
  for (const operation of operations) {
    if (operation.workOrderVersion !== workOrderVersion) continue;
    const key = operation.operationType === 'PACKING' ? 'packing' : 'foiling';
    totals[key] = totals[key].plus(operation.carriedWorkOrderProgressQty.toString());
  }
  return totals;
}

/** 当前版本没有烫金工序的款式件数，这部分不经过烫金就能包装。 */
export function foilFreeQuantity(
  orderTotal: Decimal,
  workOrderVersion: number,
  operations: readonly StageOperation[],
): Decimal {
  const foiled = operations
    .filter((row) => row.workOrderVersion === workOrderVersion && row.operationType !== 'PACKING')
    .flatMap((row) => row.sources)
    .reduce((sum, source) => sum.plus(source.orderItem?.quantity ?? 0), new Decimal(0));
  return Decimal.max(0, orderTotal.minus(foiled));
}

/** 包装件数超过已烫金与不需要烫金的件数之和，多为烫金漏报。 */
export function isPackingAhead(foiling: Decimal, packing: Decimal, foilFree: Decimal.Value): boolean {
  return packing.gt(foiling.plus(foilFree));
}

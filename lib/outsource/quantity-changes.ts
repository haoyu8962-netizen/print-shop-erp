type OutsourceItemQuantity = { orderItemId: string; quantity: number };

/** 表单提交时页面显示的数量（expected）与工单当前数量（current）不同的一款。 */
export type OutsourceQuantityChange = {
  orderItemId: string;
  sequence: number;
  fig: number | null;
  name: string;
  expected: number;
  current: number;
};

/** 逐款比较，不比较合计：两款数量互换时合计不变。 */
export function findOutsourceQuantityChanges(
  submitted: readonly OutsourceItemQuantity[],
  items: readonly { id: string; sequence: number; fig: number | null; name: string; quantity: number }[],
): OutsourceQuantityChange[] {
  const expectedById = new Map(submitted.map((row) => [row.orderItemId, row.quantity]));
  return items.flatMap((item) => {
    const expected = expectedById.get(item.id);
    return expected === undefined || expected === item.quantity
      ? []
      : [{ orderItemId: item.id, sequence: item.sequence, fig: item.fig, name: item.name, expected, current: item.quantity }];
  }).sort((left, right) => left.sequence - right.sequence);
}

/** 逐款数量必须与所选款式一一对应。 */
export function coversSelectedOutsourceItems(
  submitted: readonly OutsourceItemQuantity[],
  orderItemIds: readonly string[],
): boolean {
  const ids = new Set(submitted.map((row) => row.orderItemId));
  return ids.size === submitted.length && ids.size === orderItemIds.length && orderItemIds.every((id) => ids.has(id));
}

/** 重试时与创建当时保存的逐款数量比较；早期外协单没有逐款记录时只能核对合计。 */
export function matchesFrozenOutsourceQuantities(
  submitted: readonly OutsourceItemQuantity[],
  frozen: readonly OutsourceItemQuantity[],
  frozenTotal: number,
): boolean {
  if (frozen.length === 0) return submitted.reduce((sum, row) => sum + row.quantity, 0) === frozenTotal;
  const frozenById = new Map(frozen.map((row) => [row.orderItemId, row.quantity]));
  return submitted.length === frozenById.size && submitted.every((row) => frozenById.get(row.orderItemId) === row.quantity);
}

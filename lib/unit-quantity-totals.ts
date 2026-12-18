import Decimal from 'decimal.js';

// 不同物料的计量单位不能相加：数量合计一律按单位分组。
// 纯函数、无数据库依赖，服务端汇总和客户端页面共用。

export type UnitQuantity = { unit: string; quantity: string };

/** 按单位累加数量，忽略 0；结果按单位名称排序，数量保留两位小数。 */
export function sumQuantitiesByUnit(
  entries: Iterable<{ unit: string; quantity: Decimal.Value }>,
): UnitQuantity[] {
  const byUnit = new Map<string, Decimal>();
  for (const entry of entries) {
    const quantity = new Decimal(entry.quantity);
    if (quantity.isZero()) continue;
    const unit = entry.unit.trim();
    byUnit.set(unit, (byUnit.get(unit) ?? new Decimal(0)).plus(quantity));
  }
  return [...byUnit]
    .sort(([a], [b]) => a.localeCompare(b, 'zh-Hans-CN'))
    .map(([unit, quantity]) => ({ unit, quantity: quantity.toFixed(2) }));
}

/** 「1.00 个、2.50 箱」；没有数量时显示 0。 */
export function unitQuantityText(totals: readonly UnitQuantity[]): string {
  if (totals.length === 0) return '0';
  return totals
    .map(({ unit, quantity }) => (unit ? `${quantity} ${unit}` : quantity))
    .join('、');
}

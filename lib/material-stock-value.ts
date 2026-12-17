import Decimal from 'decimal.js';

/**
 * 单种物料的库存参考金额，取到分。合计必须累加这里返回的金额，
 * 才能等于页面和导出中各行之和。没有参考成本时为空。
 */
export function materialStockValue(
  quantity: { toString(): string },
  averageCost: { toString(): string } | null,
): string | null {
  return averageCost === null
    ? null
    : new Decimal(quantity.toString()).times(averageCost.toString()).toFixed(2);
}

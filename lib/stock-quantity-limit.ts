import Decimal from 'decimal.js';

/** 库位余额和物料合计都存为 Decimal(12,2)；合计不小于任一库位，只需检查合计。 */
export const STOCK_QUANTITY_MAX = '9999999999.99';

export function exceedsStockQuantityMax(total: Decimal.Value): boolean {
  return new Decimal(total).gt(STOCK_QUANTITY_MAX);
}

import Decimal from 'decimal.js';

const PACKAGING_UNIT_PRICE_MAX = new Decimal('999999.9999');

/** 包装组小计：每袋（盒）单价 × 实际袋（盒）数，四舍五入到分；人工核价保存与页面预览共用。 */
export function packagingGroupSubtotal(unitPrice: Decimal.Value, count: number): Decimal {
  return new Decimal(unitPrice).times(count).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
}

/** 页面录入的单价可保存时返回两位小数的小计，否则返回 null。 */
export function draftPackagingGroupSubtotal(unitPrice: string, count: number): string | null {
  const text = unitPrice.trim();
  if (!text) return null;
  let parsed: Decimal;
  try {
    parsed = new Decimal(text);
  } catch {
    return null;
  }
  if (!parsed.isFinite() || parsed.isNegative() || parsed.decimalPlaces() > 4 || parsed.gt(PACKAGING_UNIT_PRICE_MAX)) return null;
  return packagingGroupSubtotal(parsed, count).toFixed(2);
}

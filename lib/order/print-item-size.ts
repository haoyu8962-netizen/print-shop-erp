import Decimal from 'decimal.js';
import { parseCatalogDimensions } from './catalog-pricing-facts';
import type { PrintOrderItem } from './print-types';

export type PrintItemSize = {
  customSizeRequested: boolean;
  /** 实际宽高（毫米）；改尺寸但尚未核定时为 null。 */
  dimensions: string | null;
};

/**
 * 纸面需要在规格之外标出的生产尺寸。实际宽高与所选规格一致，或旧款式没有记录宽高时返回 null，
 * 只印规格。打印模板与生产指令摘要共用，纸面尺寸变化时摘要随之变化。
 */
export function printItemSize(
  item: Pick<PrintOrderItem, 'specification' | 'customSizeRequested' | 'actualWidthMm' | 'actualHeightMm'>,
): PrintItemSize | null {
  const customSizeRequested = item.customSizeRequested === true;
  if (item.actualWidthMm == null || item.actualHeightMm == null) {
    return customSizeRequested ? { customSizeRequested, dimensions: null } : null;
  }
  const width = new Decimal(item.actualWidthMm);
  const height = new Decimal(item.actualHeightMm);
  const catalog = parseCatalogDimensions(item.specification);
  if (!customSizeRequested && catalog && width.eq(catalog.widthMm) && height.eq(catalog.heightMm)) return null;
  return { customSizeRequested, dimensions: `${width.toString()}×${height.toString()}` };
}

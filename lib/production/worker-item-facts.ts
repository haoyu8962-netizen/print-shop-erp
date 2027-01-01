import type { Prisma } from '@/generated/prisma/client';
import { printItemSize } from '@/lib/order/print-item-size';
import { externalPriceBusinessText } from '@/lib/price/external-price-display';
import { orderItemPaperLabel } from '@/lib/rules/paper-label';

/** 师傅端说明规格所需的字段；读取款式规格的查询都带上，尺寸才能与打印单一致。 */
export const WORKER_ITEM_SPECIFICATION_SELECT = {
  specification: true,
  customSizeRequested: true,
  actualWidthMm: true,
  actualHeightMm: true,
} satisfies Prisma.OrderItemSelect;

export const WORKER_ITEM_PAPER_SELECT = {
  paperType: true,
  paperWeightGsm: true,
} satisfies Prisma.OrderItemSelect;

export type WorkerItemSpecification = Prisma.OrderItemGetPayload<{ select: typeof WORKER_ITEM_SPECIFICATION_SELECT }>;
export type WorkerItemPaper = Prisma.OrderItemGetPayload<{ select: typeof WORKER_ITEM_PAPER_SELECT }>;

/**
 * 师傅端显示的规格。实际宽高与所选规格不同或款式改尺寸时先写实际尺寸，再写规格，
 * 判断与打印单共用 printItemSize；规格和尺寸都没有记录时返回 null。
 */
export function workerItemSpecificationLabel(item: WorkerItemSpecification): string | null {
  const specification = item.specification ? externalPriceBusinessText(item.specification) || null : null;
  const size = printItemSize({
    specification: item.specification,
    customSizeRequested: item.customSizeRequested,
    actualWidthMm: item.actualWidthMm?.toString() ?? null,
    actualHeightMm: item.actualHeightMm?.toString() ?? null,
  });
  if (!size) return specification;
  const actual = size.dimensions
    ? `${size.customSizeRequested ? '改尺寸 ' : ''}${size.dimensions} 毫米`
    : '改尺寸待核定';
  return `${actual}，${size.customSizeRequested ? '原规格' : '规格'} ${specification ?? '未填'}`;
}

/** 师傅端显示的纸张：现行叫法加克重。 */
export function workerItemPaperLabel(item: WorkerItemPaper): string | null {
  return item.paperType
    ? orderItemPaperLabel(externalPriceBusinessText(item.paperType), item.paperWeightGsm)
    : null;
}

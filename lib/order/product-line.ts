import { Prisma } from '../../generated/prisma/client';
import type { OrderItemPricingRoute, OrderPurpose, ProductCategory } from '../../generated/prisma/enums';
import { productCategoryLabel } from '../auth/role-labels';
import { orderItemTypeLabel } from './item-label';
import { ORDER_PURPOSE_LABELS } from './purpose';

export const PRODUCT_LINE_NOTE = '同一工单可属于多条产品线，各组不可相加。';

type ProductLineItem = { pricingRoute: OrderItemPricingRoute; category: ProductCategory | null };
type ProductLineCount = { name: string; count: number };

/**
 * 工单所属的全部产品线，同一产品线只列一次。寄样单独列出；其余按款式「类型」
 * （与打印单、导出一致），没有类型的历史款式沿用产品分类。
 */
export function orderProductLines(purpose: OrderPurpose, items: readonly ProductLineItem[]): string[] {
  if (purpose === 'SAMPLE_SHIPMENT') return [ORDER_PURPOSE_LABELS.SAMPLE_SHIPMENT];
  return [...new Set(items.map((item) => orderItemTypeLabel(item.pricingRoute)
    ?? (item.category ? productCategoryLabel(item.category) : '未分类')))];
}

/** 同名产品线合并，按工单数从多到少排列；数量相同时按名称排列。 */
export function sumProductLines(rows: readonly ProductLineCount[]): ProductLineCount[] {
  const totals = new Map<string, number>();
  for (const row of rows) totals.set(row.name, (totals.get(row.name) ?? 0) + row.count);
  return [...totals].map(([name, count]) => ({ name, count }))
    .sort((left, right) => right.count - left.count || left.name.localeCompare(right.name));
}

/** 在数据库中按款式组合汇总工单数，不逐单读取。where 中工单表的别名为 o。 */
export async function countOrderProductLines(
  client: Pick<Prisma.TransactionClient, '$queryRaw'>,
  where: Prisma.Sql,
): Promise<ProductLineCount[]> {
  const rows = await client.$queryRaw<Array<{ purpose: OrderPurpose; items: ProductLineItem[]; count: bigint }>>`
    SELECT scope.purpose, scope.items, count(*) AS count FROM (
      SELECT o.id, o.purpose::text AS purpose, COALESCE(
        jsonb_agg(DISTINCT jsonb_build_object('pricingRoute', i."pricingRoute", 'category', p.category))
          FILTER (WHERE i.id IS NOT NULL), '[]'::jsonb) AS items
      FROM "Order" o LEFT JOIN "OrderItem" i ON i."orderId" = o.id LEFT JOIN "Product" p ON p.id = i."productId"
      WHERE ${where} GROUP BY o.id
    ) scope GROUP BY scope.purpose, scope.items`;
  return sumProductLines(rows.flatMap((row) => orderProductLines(row.purpose, row.items).map((name) => ({ name, count: Number(row.count) }))));
}

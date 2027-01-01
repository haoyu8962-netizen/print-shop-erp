import { Prisma } from '../../generated/prisma/client';
import type { OrderItemPricingRoute, OrderPurpose, ProductCategory } from '../../generated/prisma/enums';
import { productCategoryLabel } from '../auth/role-labels';
import { orderItemTypeLabel } from './item-label';
import { ORDER_PURPOSE_LABELS } from './purpose';

const MIXED_PRODUCT_LINE = '多种产品线';
const UNKNOWN_PRODUCT_LINE = '未分类';
export const PRODUCT_LINE_NOTE = `每张工单只计一次，含多种产品线的归入“${MIXED_PRODUCT_LINE}”，各组合计等于提交工单数。`;

type ProductLineItem = { pricingRoute: OrderItemPricingRoute; category: ProductCategory | null };
type ProductLineCount = { name: string; count: number };

/**
 * 工单所属的产品线，每张工单只有一个，各组合计等于工单数。寄样单独列出；其余按款式「类型」
 * （与打印单、导出一致），没有类型的历史款式沿用产品分类；一单含多种时归入“多种产品线”。
 */
export function orderProductLine(purpose: OrderPurpose, items: readonly ProductLineItem[]): string {
  if (purpose === 'SAMPLE_SHIPMENT') return ORDER_PURPOSE_LABELS.SAMPLE_SHIPMENT;
  const lines = new Set(items.map((item) => orderItemTypeLabel(item.pricingRoute)
    ?? (item.category ? productCategoryLabel(item.category) : UNKNOWN_PRODUCT_LINE)));
  if (lines.size > 1) return MIXED_PRODUCT_LINE;
  return [...lines][0] ?? UNKNOWN_PRODUCT_LINE;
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
  return sumProductLines(rows.map((row) => ({ name: orderProductLine(row.purpose, row.items), count: Number(row.count) })));
}

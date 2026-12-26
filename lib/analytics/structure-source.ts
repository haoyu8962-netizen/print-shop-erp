import 'server-only';
import { Prisma } from '@/generated/prisma/client';
import { PAPER_TERMS, paperFilterValues } from '@/lib/rules/paper-label';
import { canonicalAnalyticsCraft, equivalentCraftIds } from './crafts';
import {
  ANALYTICS_GROUP_PREVIEW, ANALYTICS_PAGE_SIZE, ANALYTICS_RECORD_LIMIT, STRUCTURE_ITEM_LIMIT,
  STRUCTURE_ORDER_LIMIT, analyticsRange, AnalyticsInputError, type AnalyticsFilters,
} from './filters';
import type { AnalyticsTx } from './queries';
import { analyticsSalesCondition } from './sales-scope';

export type StructureDimension = 'craft' | 'paper' | 'specification';
type Aggregate = {
  dimension: StructureDimension | 'summary';
  key: string;
  orders: bigint;
  quantity: bigint;
  count: bigint;
};
export type StructureItem = {
  orderId: string;
  orderNo: string;
  customName: string | null;
  craft: string | null;
  crafts: string[] | null;
  paperType: string | null;
  specification: string | null;
  quantity: number;
};

function itemScope(filters: AnalyticsFilters, names: Map<string, string>) {
  const { gte, lt } = analyticsRange(filters);
  const ids = filters.craft ? equivalentCraftIds(filters.craft, names) : [];
  const query = `%${filters.q}%`;
  return Prisma.sql`
    FROM "Order" o JOIN "OrderItem" i ON i."orderId" = o.id
    WHERE o."submittedAt" >= ${gte} AND o."submittedAt" < ${lt} AND o.status != 'CANCELLED'
    ${analyticsSalesCondition(filters.sales)}
    ${filters.customer ? Prisma.sql`AND o."customerRef" = ${filters.customer}` : Prisma.empty}
    ${filters.q ? Prisma.sql`AND (o."orderNo" ILIKE ${query} OR o."customName" ILIKE ${query}
                           OR o."customerRef" ILIKE ${query})` : Prisma.empty}
    ${filters.paper ? Prisma.sql`AND i."paperType" IN (${Prisma.join(paperFilterValues(filters.paper))})` : Prisma.empty}
    ${ids.length ? Prisma.sql`AND (i.craft::text = ${ids[0]} OR i.crafts && ARRAY[${Prisma.join(ids)}]::text[])` : Prisma.empty}
  `;
}

// 一份款式只计一次订购数量。多道工艺逐款去重后，分别统计该工艺的工单数和订购数量。
export async function structureSource(tx: AnalyticsTx, filters: AnalyticsFilters, all: boolean) {
  const started = performance.now();
  const crafts = await tx.craft.findMany({ select: { id: true, name: true } });
  const names = new Map(crafts.map(craft => [craft.id, craft.name]));
  const aliases = Object.fromEntries(crafts.map(({ id }) => [id, canonicalAnalyticsCraft(id, names)])
    .filter(([id, key]) => id !== key));
  const scope = itemScope(filters, names);
  // 每种原始纸名只换算一次，按现行名称分组后再统计不同工单，避免同单多个旧名称重复计数。
  const paperKey = PAPER_TERMS.reduce((label, [pattern, replacement]) =>
    Prisma.sql`regexp_replace(${label}, ${pattern.source}, ${replacement}, 'g')`, Prisma.sql`paper`);
  const aggregates = await tx.$queryRaw<Aggregate[]>`
    WITH matched AS MATERIALIZED (
      SELECT i."orderId", i.quantity, COALESCE(i."paperType", '') AS paper,
             COALESCE(i.specification, '') AS specification, array_prepend(i.craft::text, i.crafts) AS crafts
      ${scope}
      LIMIT ${STRUCTURE_ITEM_LIMIT + 1}
    ), totals AS (
      SELECT count(DISTINCT "orderId") AS orders, count(*) AS count, COALESCE(sum(quantity), 0) AS quantity
      FROM matched
    ), eligible AS NOT MATERIALIZED (
      SELECT * FROM matched WHERE (SELECT orders <= ${STRUCTURE_ORDER_LIMIT} AND count <= ${STRUCTURE_ITEM_LIMIT} FROM totals)
    ), paper_keys AS MATERIALIZED (
      SELECT paper, ${paperKey} AS key FROM (SELECT DISTINCT paper FROM eligible) labels
    ), craft_keys AS MATERIALIZED (
      SELECT sets.crafts, COALESCE(c.key, '') AS key
      FROM (SELECT DISTINCT crafts FROM eligible) sets
      LEFT JOIN LATERAL (
        SELECT DISTINCT COALESCE(${JSON.stringify(aliases)}::jsonb ->> value, value) AS key
        FROM unnest(sets.crafts) AS raw(value) WHERE value IS NOT NULL
      ) c ON true
    ), groups AS (
      SELECT 'paper' AS dimension, p.key, count(DISTINCT "orderId") AS orders, sum(quantity) AS quantity
        FROM eligible e JOIN paper_keys p ON p.paper = e.paper GROUP BY p.key
      UNION ALL
      SELECT 'specification', specification, count(DISTINCT "orderId"), sum(quantity)
        FROM eligible GROUP BY specification
      UNION ALL
      SELECT 'craft', c.key, count(DISTINCT "orderId"), sum(quantity)
        FROM eligible m JOIN craft_keys c ON c.crafts = m.crafts GROUP BY c.key
    ), ranked AS (
      SELECT *, count(*) OVER (PARTITION BY dimension) AS count,
             row_number() OVER (PARTITION BY dimension ORDER BY quantity DESC, key) AS position FROM groups
    )
    SELECT 'summary' AS dimension, '' AS key, orders, quantity, count FROM totals
    UNION ALL
    SELECT dimension, key, orders, quantity, count FROM ranked
    WHERE position <= ${all ? ANALYTICS_RECORD_LIMIT : ANALYTICS_GROUP_PREVIEW}
    ORDER BY dimension, quantity DESC, key`;
  const summary = aggregates.find(row => row.dimension === 'summary');
  if (!summary) throw new Error('经营分析缺少款式合计');
  if (process.env.NODE_ENV === 'production') {
    // 只记录负载数字。达到扫描上限时，工单和款式数量均为已扫描的部分。
    console.info('[analytics:structure]', JSON.stringify({
      scope: all ? 'all' : 'page', orders: Number(summary.orders), items: Number(summary.count),
      partial: summary.count > STRUCTURE_ITEM_LIMIT, summaryMs: Math.round(performance.now() - started),
    }));
  }
  if (summary.count > STRUCTURE_ITEM_LIMIT || summary.orders > STRUCTURE_ORDER_LIMIT) {
    throw new AnalyticsInputError(`一次最多分析 ${STRUCTURE_ORDER_LIMIT} 张工单、${STRUCTURE_ITEM_LIMIT} 款，请缩短日期范围或增加筛选条件。`);
  }
  const groups = aggregates.filter(row => row.dimension !== 'summary');
  if (all && groups.some(group => group.count > ANALYTICS_RECORD_LIMIT)) {
    throw new AnalyticsInputError(`单项分组超过 ${ANALYTICS_RECORD_LIMIT} 项，请缩短日期范围或增加筛选条件。`);
  }
  const detail = Prisma.sql`
    SELECT i."orderId", o."orderNo", o."customName", i.craft::text AS craft, i.crafts,
           i."paperType", i.specification, i.quantity
    ${scope}
    ORDER BY o."submittedAt" DESC, o.id DESC, i.sequence, i.id`;
  return { names, summary, groups, detail };
}

export function structurePage(tx: AnalyticsTx, detail: Prisma.Sql, page: number) {
  const offset = (page - 1) * ANALYTICS_PAGE_SIZE;
  return tx.$queryRaw<StructureItem[]>`${detail} LIMIT ${ANALYTICS_PAGE_SIZE} OFFSET ${offset}`;
}

// 游标随只读事务结束而释放。明细排序只执行一次，导出期间沿用汇总的数据库快照。
export async function* structureBatches(tx: AnalyticsTx, detail: Prisma.Sql) {
  await tx.$executeRaw`DECLARE analytics_details NO SCROLL CURSOR FOR ${detail}`;
  while (true) {
    const batch = await tx.$queryRaw<StructureItem[]>`FETCH FORWARD 4096 FROM analytics_details`;
    if (!batch.length) break;
    yield batch;
  }
  await tx.$executeRaw`CLOSE analytics_details`;
}

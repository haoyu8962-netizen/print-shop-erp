import 'server-only';
import { cache } from 'react';
import Decimal from 'decimal.js';
import { Prisma } from '@/generated/prisma/client';
import { Role, OrderCraft } from '@/generated/prisma/enums';
import { db } from '@/lib/db';
import { UnauthorizedError } from '@/lib/auth/errors';
import { paperFilterValues } from '@/lib/rules/paper-label';
import { equivalentCraftIds } from './crafts';
import { structureQueue } from './structure-queue';
import { analyticsSalesAccountCondition, analyticsSalesCondition, analyticsSalesWhere } from './sales-scope';
import { todayShanghai } from '@/lib/dashboard/shanghai-clock';
import { ANALYTICS_RECORD_LIMIT, AnalyticsInputError, analyticsRange, type AnalyticsFilters } from './filters';

export type AnalyticsActor = { id: string; role: Role };
export function assertAnalyticsActor(actor: AnalyticsActor) {
  if (actor.role !== Role.ADMIN) throw new UnauthorizedError('无权查看经营数据');
}
export type AnalyticsTx = Prisma.TransactionClient;
export async function analyticsRead<T>(
  actor: AnalyticsActor, read: (tx: AnalyticsTx) => Promise<T>,
  purpose: 'report' | 'structure' | 'structureCsv' = 'report', signal?: AbortSignal,
): Promise<T> {
  assertAnalyticsActor(actor);
  const run = (timeout: number) => db.$transaction(async tx => {
    await tx.$executeRaw`SET TRANSACTION READ ONLY`;
    await tx.$executeRaw`SET LOCAL statement_timeout = '8s'`;
    return read(tx);
  }, { isolationLevel: 'RepeatableRead', timeout, maxWait: 5_000 });
  if (purpose === 'report') return run(15_000);
  return structureQueue()(purpose === 'structureCsv', run, signal);
}

export function orderWhere(filters: AnalyticsFilters, includeCancelled = false, craftIds?: string[]): Prisma.OrderWhereInput {
  const items: Prisma.OrderItemWhereInput = {
    ...(filters.paper ? { paperType: { in: paperFilterValues(filters.paper) } } : {}),
    ...(filters.craft ? { OR: [
      ...(Object.values(OrderCraft).includes(filters.craft as OrderCraft) ? [{ craft: filters.craft as OrderCraft }] : []),
      { crafts: craftIds ? { hasSome: craftIds } : { has: filters.craft } },
    ] } : {}),
  };
  return {
    submittedAt: analyticsRange(filters),
    ...(!includeCancelled ? { status: { not: 'CANCELLED' } } : {}),
    ...(filters.sales ? { AND: [analyticsSalesWhere(filters.sales)] } : {}),
    ...(filters.customer ? { customerRef: filters.customer } : {}),
    ...(filters.paper || filters.craft ? { items: { some: items } } : {}),
    ...(filters.q ? { OR: [{ orderNo: { contains: filters.q, mode: 'insensitive' } }, { customName: { contains: filters.q, mode: 'insensitive' } }, { customerRef: { contains: filters.q, mode: 'insensitive' } }] } : {}),
  };
}

const orderSelect = {
  id: true, orderNo: true, customName: true, customerRef: true, submittedAt: true,
  status: true, kind: true, sourceOrderId: true, settlementType: true, billingMode: true, pricingStatus: true,
  processingAmount: true, packagingAmount: true, settledFee: true, settledAt: true,
  submitter: { select: { id: true, displayName: true, role: true } },
  sourceOrder: { select: { orderNo: true, submitter: { select: { id: true, displayName: true, role: true } } } },
  purpose: true, items: { select: { pricingRoute: true, product: { select: { category: true } } } },
  customerCharges: { select: { amount: true, status: true, category: { select: { name: true } } } },
  agentMonthlyBillItem: { select: { settledFeeSnapshot: true, settlementDetailSnapshot: true, credits: { select: { requestedAmount: true, allocations: { select: { amount: true, bill: { select: { status: true } } } } } }, bill: { select: { id: true, status: true } } } },
} satisfies Prisma.OrderSelect;
export type AnalyticsOrder = Prisma.OrderGetPayload<{ select: typeof orderSelect }>;

export function checkRecordLimit(count: number, limit = ANALYTICS_RECORD_LIMIT) {
  if (count > limit) throw new AnalyticsInputError(`当前范围超过 ${limit} 条记录，请缩短日期范围或增加筛选条件。`);
}
export async function readOrders(tx: AnalyticsTx, filters: AnalyticsFilters, includeCancelled = false) {
  let craftIds: string[] | undefined;
  if (filters.craft) {
    const crafts = await tx.craft.findMany({ select: { id: true, name: true } });
    const names = new Map(crafts.map(craft => [craft.id, craft.name]));
    craftIds = equivalentCraftIds(filters.craft, names);
    filters = { ...filters, craft: craftIds[0] };
  }
  const where = orderWhere(filters, includeCancelled, craftIds);
  const count = await tx.order.count({ where });
  checkRecordLimit(count);
  // 工艺、纸张仍由工单查询筛选。只有总览导出的产品线分布需要读取款式。
  const query = { where, orderBy: [{ submittedAt: 'desc' }, { id: 'desc' }], take: ANALYTICS_RECORD_LIMIT } satisfies Prisma.OrderFindManyArgs;
  if (filters.view === 'overview') return tx.order.findMany({ ...query, select: orderSelect });
  const rows = await tx.order.findMany({ ...query, select: { ...orderSelect, items: false } });
  return rows.map(order => ({ ...order, items: [] }));
}

export const getAnalyticsCrafts = cache((actor: AnalyticsActor) => analyticsRead(actor, tx => tx.craft.findMany({ select: { id: true, name: true }, orderBy: { name: 'asc' } })));

export type AnalyticsSalesOption = { id: string; displayName: string; current: boolean };
/** 不设人数上限：报表能统计到的销售都要能选到。 */
export const getAnalyticsSales = cache((actor: AnalyticsActor) => analyticsRead(actor, tx => tx.$queryRaw<AnalyticsSalesOption[]>`
  SELECT u.id, u."displayName", u.role = 'SALES' AS current FROM "User" u
  WHERE ${analyticsSalesAccountCondition}
  ORDER BY current DESC, u."displayName", u.id`));

export async function readAnalyticsFinance(tx: AnalyticsTx, filters: AnalyticsFilters) {
    const scope = filters.sales ? { agentUserId: filters.sales } : {};
    const [issued, receipts, outstanding, settled] = await Promise.all([
      tx.agentMonthlyBill.aggregate({ where: { ...scope, status: { in: ['CONFIRMED', 'PAID'] }, confirmedAt: analyticsRange(filters) }, _sum: { totalAmount: true }, _count: true }),
      tx.agentMonthlyBillReceipt.aggregate({ where: { receivedAt: analyticsRange(filters), ...(filters.sales ? { bill: { agentUserId: filters.sales } } : {}) }, _sum: { amount: true }, _count: true }),
      tx.agentMonthlyBill.aggregate({ where: { ...scope, status: 'CONFIRMED' }, _sum: { totalAmount: true }, _count: true }),
      tx.order.aggregate({ where: { settlementType: 'EXTERNAL_SALES', settledAt: analyticsRange(filters), ...(filters.sales ? { submitterId: filters.sales } : {}) }, _sum: { settledFee: true }, _count: true }),
    ]);
    const money = (value: { toString(): string } | null) => new Decimal(value?.toString() ?? 0).toFixed(2);
    return { issued: money(issued._sum.totalAmount), received: money(receipts._sum.amount), outstanding: money(outstanding._sum.totalAmount), settled: money(settled._sum.settledFee) };
}
export const getAnalyticsFinance = (actor: AnalyticsActor, filters: AnalyticsFilters) => analyticsRead(actor, tx => readAnalyticsFinance(tx, filters));

export async function readAnalyticsTrend(tx: AnalyticsTx, filters: AnalyticsFilters) {
    const { gte, lt } = analyticsRange(filters);
    const monthly = (lt.getTime() - gte.getTime()) / 86400000 > 62;
    const format = monthly ? 'YYYY-MM' : 'YYYY-MM-DD';
    const rows = await tx.$queryRaw<Array<{ day: string; count: bigint; submitted: bigint }>>`
      WITH events AS (
        SELECT o."completedAt" AS date, 1 AS completed, 0 AS submitted FROM "Order" o
        WHERE o."completedAt" >= ${gte} AND o."completedAt" < ${lt} AND o.status != 'CANCELLED'
        ${analyticsSalesCondition(filters.sales)}
        UNION ALL
        SELECT o."submittedAt" AS date, 0 AS completed, 1 AS submitted FROM "Order" o
        WHERE o."submittedAt" >= ${gte} AND o."submittedAt" < ${lt} AND o.status != 'CANCELLED'
        ${analyticsSalesCondition(filters.sales)}
      )
      SELECT to_char(((date AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Shanghai'), ${format}) AS day,
        sum(completed) AS count, sum(submitted) AS submitted FROM events GROUP BY day ORDER BY day`;
    const counts = new Map(rows.map(row => [row.day, { count: Number(row.count), submitted: Number(row.submitted) }]));
    const keys = new Set<string>();
    for (let time = gte.getTime(); time < lt.getTime(); time += 86400000) keys.add(todayShanghai(new Date(time)).slice(0, monthly ? 7 : 10));
    return [...keys].map(day => ({ day, count: counts.get(day)?.count ?? 0, submitted: counts.get(day)?.submitted ?? 0 }));
}
export const getAnalyticsTrend = (actor: AnalyticsActor, filters: AnalyticsFilters) => analyticsRead(actor, tx => readAnalyticsTrend(tx, filters));

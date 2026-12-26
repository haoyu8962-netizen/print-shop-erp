import { ORDER_EXTERNAL_SALES_SELECT, orderExternalSalesName } from './external-sales-name';
import { Prisma } from '../../generated/prisma/client';
import { OrderStatus } from '../../generated/prisma/enums';
import { db } from '../db';
import { todayShanghai } from '../dashboard/shanghai-clock';
import {
  overdueCutoff,
  PROMISE_ALERT_STATUSES,
  promisedDaysLeft,
} from './promised-date';

// 每日「交期逾期」推送的扫描查询。
//
// 为什么不复用 lib/dashboard/owner-watchlist 的 getDueOrders：两者对
// 边界的要求正好相反。看板要的是「首屏能看完的前 N 条」，推送要的是
// 「今天该催的每一单」。共用一个查询时，看板替推送背了整个预警窗口的
// 全表扫描，推送又替看板背了 due-soon 的行再在 JS 里 filter 掉——两边
// 都拿不到自己想要的形状。
//
// 「逾期」的边界统一由 lib/order/promised-date 的 overdueCutoff 给出，
// 不在这里重算时区。

// fan-out 安全阀：单次推送最多发多少条。这不是业务阈值，是防止一次
// cron 把几百条消息灌进企业微信群（机器人有每分钟条数限制）、并顺带
// 把 durable 队列刷爆的工程上限。真的长期撞到这个数，说明积压需要业务
// 口径来收（哪些单不再预警），而不是把这个数字调大。
export const ORDER_OVERDUE_NOTIFY_CAP = 200;

export type OverdueOrderRow = {
  id: string;
  orderNo: string;
  /** 工单归属的外部销售（免费重做取原单销售）。 */
  externalSalesName: string | null;
  /** @deprecated 客户自 2026-09-13 起不再录入；仅供旧自定义模板。 */
  customerRef: string | null;
  status: OrderStatus;
  promisedDate: Date;
  // 已逾期天数，恒 >= 1（SQL 边界已经把「今天到期」排除）
  daysOverdue: number;
};

export type OverdueOrderScan = {
  rows: OverdueOrderRow[];
  truncated: boolean;
  remainingCount: number;
};

function overdueSource(cutoff: Date) {
  // 去掉同日记录，重试时沿用当天的优先顺序。各渠道按工单合并，只看本次交期之后的成功提醒。
  return Prisma.sql`
    WITH sent AS (
      SELECT "relatedOrderId" AS id, max("sentAt") AS latest
      FROM "NotificationLog"
      WHERE "eventType" = 'ORDER_OVERDUE' AND status = 'SUCCESS' AND "sentAt" < ${cutoff}
        AND "relatedOrderId" IS NOT NULL
      GROUP BY "relatedOrderId"
    ), due AS (
      SELECT o.id, o."promisedDate", o."isUrgent", o."orderNo", sent.latest
      FROM "Order" o LEFT JOIN sent ON sent.id = o.id AND sent.latest >= o."promisedDate"
      WHERE o."promisedDate" < ${cutoff}
        AND o.status = ANY(ARRAY[${Prisma.join([...PROMISE_ALERT_STATUSES])}]::"OrderStatus"[])
    )`;
}

export async function overdueReminderCounts(tx: Prisma.TransactionClient, now: Date) {
  const cutoff = overdueCutoff(now);
  const threeDaysAgo = new Date(cutoff.getTime() - 3 * 86_400_000);
  const [counts] = await tx.$queryRaw<Array<{ due: number; neverSent: number; missedThreeDays: number }>>`
    ${overdueSource(cutoff)}
    SELECT count(*)::int AS due,
           count(*) FILTER (WHERE latest IS NULL)::int AS "neverSent",
           count(*) FILTER (WHERE "promisedDate" < ${threeDaysAgo}
             AND (latest IS NULL OR latest < ${threeDaysAgo}))::int AS "missedThreeDays"
    FROM due`;
  if (!counts) throw new Error('逾期提醒统计缺少合计');
  return counts;
}

async function overduePriorities(tx: Prisma.TransactionClient, cutoff: Date, cap: number, day: number) {
  // 扣除前面各组占用的名额，再按本组每天能选到的数量轮换。相同优先级的工单依次进入名单。
  return tx.$queryRaw<Array<{ id: string; total: bigint }>>`
    ${overdueSource(cutoff)}, ranked AS (
      SELECT id, latest, count(*) OVER () AS total,
             ${cap} + 1 - rank() OVER (ORDER BY latest ASC NULLS FIRST) AS available,
             count(*) OVER (PARTITION BY latest) AS cohort,
             row_number() OVER (
               PARTITION BY latest ORDER BY "promisedDate", "isUrgent" DESC, "orderNo"
             ) - 1 AS position
      FROM due
    )
    SELECT id, total FROM ranked WHERE available > 0
    ORDER BY latest ASC NULLS FIRST,
      CASE WHEN cohort > available THEN mod(position + cohort - mod(${day}::bigint * available, cohort), cohort)
           ELSE position END
    LIMIT ${cap}`;
}

export async function scanOverdueOrders(
  now: Date = new Date(),
  cap: number = ORDER_OVERDUE_NOTIFY_CAP,
): Promise<OverdueOrderScan> {
  return db.$transaction(tx => scanOverdueOrdersInTx(tx, now, cap), { isolationLevel: 'RepeatableRead' });
}

export async function scanOverdueOrdersInTx(
  tx: Prisma.TransactionClient,
  now: Date,
  cap: number,
): Promise<OverdueOrderScan> {
  if (!Number.isSafeInteger(cap) || cap <= 0 || cap > ORDER_OVERDUE_NOTIFY_CAP) {
    throw new RangeError('逾期提醒数量超出允许范围');
  }
  const cutoff = overdueCutoff(now);
  const where: Prisma.OrderWhereInput = {
    status: { in: [...PROMISE_ALERT_STATUSES] },
    // daysLeft < 0 的 SQL 形态；今天到期（daysLeft = 0）不推送。
    promisedDate: { lt: cutoff },
    NOT: { promisedDate: null },
  };

  const query = {
    where,
    orderBy: [
      { promisedDate: 'asc' },
      { isUrgent: 'desc' },
      { orderNo: 'asc' },
    ],
    select: {
      id: true,
      orderNo: true,
      customerRef: true,
      ...ORDER_EXTERNAL_SALES_SELECT,
      status: true,
      promisedDate: true,
    },
  } satisfies Prisma.OrderFindManyArgs;

  async function selectOrders() {
    const first = await tx.order.findMany({ ...query, take: cap + 1 });
    if (first.length <= cap) return { selected: first, remainingCount: 0 };

    const day = Date.parse(todayShanghai(now)) / 86_400_000;
    const priorities = await overduePriorities(tx, cutoff, cap, day);
    const total = Number(priorities[0]?.total);
    if (priorities.length !== cap || !Number.isSafeInteger(total) || total <= cap) {
      throw new Error('逾期工单数量核对失败');
    }
    const ids = priorities.map(entry => entry.id);
    const orders = await tx.order.findMany({ where: { ...where, id: { in: ids } }, select: query.select });
    const byId = new Map(orders.map(order => [order.id, order]));
    const selected = ids.map(id => {
      const order = byId.get(id);
      if (!order) throw new Error('逾期工单名单核对失败');
      return order;
    });
    return { selected, remainingCount: total - cap };
  }

  const { selected, remainingCount } = await selectOrders();
  const rows = selected.map((r) => ({
    id: r.id,
    orderNo: r.orderNo,
    externalSalesName: orderExternalSalesName(r),
    customerRef: r.customerRef,
    status: r.status,
    promisedDate: r.promisedDate as Date,
    // SQL 边界保证 daysLeft <= -1，取反必为正整数，不会漏出 -0。
    // 复用 promisedDaysLeft 而不是自己再减一遍：它已经把两边归一到
    // 上海日历日，和详情页徽标显示的天数是同一个数。
    daysOverdue: -promisedDaysLeft(r.promisedDate as Date, now),
  }));

  return { rows, truncated: remainingCount > 0, remainingCount };
}

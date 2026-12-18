import { db } from '../db';
import { formatDateShanghai } from '../format/dates';
import { orderStatusZh } from '../order/log-format';
import {
  overdueCutoff,
  PROMISE_ALERT_STATUSES,
  promisedDaysLeft,
} from '../order/promised-date';
import { NOTIFICATION_EVENTS, type NotificationEvent, type NotificationPayloadFor } from './events';

// 逾期通知在扫描时复制交期与状态，任务按批次延后执行。发送前按工单当前状态与交期
// 复核：已发货、已取消或交期改到今天以后的不再催单；仍逾期的按当前事实重写。
// 判断口径与 scanOverdueOrders 相同。

type OverdueFacts = Pick<
  NotificationPayloadFor<'ORDER_OVERDUE'>,
  'promisedDate' | 'daysOverdue' | 'status'
>;

const ALERT_STATUSES: ReadonlySet<string> = new Set(PROMISE_ALERT_STATUSES);

async function readCurrentOverdueFacts(
  orderId: unknown,
  now: Date,
): Promise<OverdueFacts | null> {
  if (typeof orderId !== 'string' || !orderId) return null;
  const order = await db.order.findUnique({
    where: { id: orderId },
    select: { status: true, promisedDate: true },
  });
  if (
    !order?.promisedDate ||
    !ALERT_STATUSES.has(order.status) ||
    order.promisedDate >= overdueCutoff(now)
  ) {
    return null;
  }
  return {
    promisedDate: formatDateShanghai(order.promisedDate),
    daysOverdue: -promisedDaysLeft(order.promisedDate, now),
    status: orderStatusZh(order.status),
  };
}

/** 仍逾期时用当前交期、天数与状态替换排队时的旧值；其他事件原样返回。 */
export async function withCurrentOverdueFacts<E extends NotificationEvent>(
  event: E,
  payload: NotificationPayloadFor<E>,
  now: Date,
): Promise<NotificationPayloadFor<E>> {
  if (event !== NOTIFICATION_EVENTS.ORDER_OVERDUE) return payload;
  const record = payload as unknown as Readonly<Record<string, unknown>>;
  const facts = await readCurrentOverdueFacts(record.orderId, now);
  return facts ? { ...payload, ...facts } : payload;
}

/** 工单仍处于需要催交的状态且交期已过时返回 true。 */
export async function overdueDeliveryIsCurrent(
  payload: Readonly<Record<string, unknown>>,
): Promise<boolean> {
  return (await readCurrentOverdueFacts(payload.orderId, new Date())) !== null;
}

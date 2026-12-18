import { db } from '../db';
import {
  ORDER_EXTERNAL_SALES_SELECT,
  orderExternalSalesName,
} from '../order/external-sales-name';
import type { NotificationEvent, NotificationPayloadFor } from './events';

// 2026-09-27 起这三类事件的载荷带 `externalSalesName`，交期逾期的默认模板也改用
// {externalSalesName}（DECISIONS 同日）。部署前入队、部署后才投递或重试的旧载荷
// 没有这个键，渲染器会把占位符原样发出去：这里按 orderId 回查工单补上，查不到
// 写“未填”。新载荷已带该键，不查库。
const EXTERNAL_SALES_PAYLOAD_EVENTS: ReadonlySet<NotificationEvent> = new Set([
  'URGENT_ORDER',
  'ORDER_COMPLETED',
  'ORDER_OVERDUE',
]);

export async function withLegacyExternalSalesName<E extends NotificationEvent>(
  event: E,
  payload: NotificationPayloadFor<E>,
): Promise<NotificationPayloadFor<E>> {
  if (!EXTERNAL_SALES_PAYLOAD_EVENTS.has(event)) return payload;
  const withCustomer = withRetiredCustomerRef(payload);
  const record = withCustomer as unknown as Readonly<Record<string, unknown>>;
  if (typeof record.externalSalesName === 'string') return withCustomer;
  return {
    ...withCustomer,
    externalSalesName: (await lookupExternalSalesName(record.orderId)) || '未填',
  } as NotificationPayloadFor<E>;
}

// 客户自 2026-09-13 起不再录入，这三类载荷的 customerRef 恒为空；管理员保留的旧模板
// 若仍引用 {customerRef}，空值会让占位符原样发到群里，这里统一写“未填”。
function withRetiredCustomerRef<P>(payload: P): P {
  const customerRef = (payload as unknown as Readonly<Record<string, unknown>>).customerRef;
  if (typeof customerRef === 'string' && customerRef.trim()) return payload;
  return { ...payload, customerRef: '未填' };
}

// 补名是尽力而为：回查失败只少一个名字，不能让本可送达的通知整体失败重试。
async function lookupExternalSalesName(orderId: unknown): Promise<string | null> {
  if (typeof orderId !== 'string' || !orderId) return null;
  try {
    const order = await db.order.findUnique({
      where: { id: orderId },
      select: ORDER_EXTERNAL_SALES_SELECT,
    });
    return order ? orderExternalSalesName(order) : null;
  } catch {
    return null;
  }
}

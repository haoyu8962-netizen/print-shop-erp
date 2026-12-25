import type { NotificationPayloadFor } from '../notification/events';

/**
 * 发货通知的内容，即时发送与持久队列共用。运单号取首个地址，即工单主运单号；
 * 没有单号时写“未填”，否则模板占位符会原样出现在群消息里。
 */
export function orderShippedNotification(
  order: { id: string; orderNo: string },
  primaryTrackingNo: string | null,
): NotificationPayloadFor<'ORDER_SHIPPED'> {
  return { orderId: order.id, orderNo: order.orderNo, trackingNo: primaryTrackingNo?.trim() || '未填' };
}

import { OrderStatus } from '../../generated/prisma/enums';
import { orderStatusZh } from '../order/log-format';

/** 旧扫码流程接收报工的工单状态；任务列表、扫码直达与报工写入共用。 */
export const REPORTABLE_ORDER_STATUSES: OrderStatus[] = [
  OrderStatus.RELEASED,
  OrderStatus.FOILING,
  OrderStatus.PACKING,
  OrderStatus.SCHEDULING,
  OrderStatus.IN_PRODUCTION,
];

const ENDED_ORDER_STATUSES: OrderStatus[] = [
  OrderStatus.SETTLED,
  OrderStatus.COMPLETED,
  OrderStatus.SHIPPED,
  OrderStatus.FINISHED,
  OrderStatus.CANCELLED,
];

export function orderAcceptsReports(status: OrderStatus): boolean {
  return REPORTABLE_ORDER_STATUSES.includes(status);
}

/** 工单当前不能报工时的说明；可以报工时为 null。 */
export function reportingClosedNotice(status: OrderStatus): string | null {
  if (orderAcceptsReports(status)) return null;
  if (status === OrderStatus.ON_HOLD) return '工单已暂停，恢复生产后才能报工。';
  return `工单${orderStatusZh(status)}，${ENDED_ORDER_STATUSES.includes(status) ? '不再接收报工' : '暂时不能报工'}。`;
}

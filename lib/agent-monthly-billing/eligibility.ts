// 月账资格的唯一定义：生成账单、未出账筛选与列表标记共用。免费重做不计入月账。
import type { Prisma } from '../../generated/prisma/client';
import { OrderBillingMode, OrderSettlementType, OrderStatus } from '../../generated/prisma/enums';

const BILLABLE_STATUSES: OrderStatus[] = [OrderStatus.SETTLED, OrderStatus.CANCELLED];

/** 已结算、应计入外部销售月账的工单；结算月份由调用方按 settledAt 限定。 */
export const MONTHLY_BILLABLE_ORDER_WHERE = {
  settlementType: OrderSettlementType.EXTERNAL_SALES,
  billingMode: OrderBillingMode.CHARGE,
  status: { in: BILLABLE_STATUSES },
  settledFee: { not: null },
  settledAt: { not: null },
} satisfies Prisma.OrderWhereInput;

export const UNBILLED_ORDER_WHERE = {
  ...MONTHLY_BILLABLE_ORDER_WHERE,
  agentMonthlyBillItem: { is: null },
} satisfies Prisma.OrderWhereInput;

/** 与 UNBILLED_ORDER_WHERE 相同的判断，用于已读出的工单。 */
export function isUnbilledOrder(order: {
  settlementType: OrderSettlementType;
  billingMode: OrderBillingMode;
  status: OrderStatus;
  settledFee: unknown;
  settledAt: Date | null;
  agentMonthlyBillItem: object | null;
}): boolean {
  return order.settlementType === OrderSettlementType.EXTERNAL_SALES
    && order.billingMode === OrderBillingMode.CHARGE
    && BILLABLE_STATUSES.includes(order.status)
    && order.settledFee !== null
    && order.settledAt !== null
    && order.agentMonthlyBillItem === null;
}

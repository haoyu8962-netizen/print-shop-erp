import { OrderPricingStatus, OrderSettlementType, OrderStatus } from '../../generated/prisma/enums';

/** Financial correction does not change any production/work-order state. */
export const FULFILLMENT_PRICING_STATUSES = [
  OrderStatus.CONFIRMED,
  OrderStatus.ON_HOLD,
  OrderStatus.RELEASED,
  OrderStatus.FOILING,
  OrderStatus.PACKING,
  OrderStatus.SCHEDULING,
  OrderStatus.IN_PRODUCTION,
  OrderStatus.COMPLETED,
  OrderStatus.SHIPPED,
] as const;

const statuses: ReadonlySet<string> = new Set(FULFILLMENT_PRICING_STATUSES);

export function isFulfillmentPricingStatus(status: string): boolean {
  return statuses.has(status);
}

/** 确认后又改变了配送方式、地址或内容，费用仍待管理员核价。 */
export function isFulfillmentPricingPending(order: {
  status: string;
  settlementType?: string;
  pricingStatus: string;
  confirmedFee: unknown;
  settledFee: unknown;
}): boolean {
  return isFulfillmentPricingStatus(order.status) && order.settlementType !== OrderSettlementType.NO_CHARGE &&
    order.pricingStatus === OrderPricingStatus.PENDING_ADMIN_CONFIRMATION && order.confirmedFee === null && order.settledFee === null;
}

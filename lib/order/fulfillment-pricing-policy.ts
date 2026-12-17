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

/** 配送方式（寄付或顺丰到付）变化产生的待核价记录。 */
export const SF_COLLECT_PENDING_SOURCE = 'SF_COLLECT_CHANGED_PENDING';

/**
 * 待核价能否在“核对物流费用”中完成。记录按版本从新到旧排列；最近一次确认之后只改过配送方式时可以，
 * 添加过地址或修改过内容的，需在“编辑全部收费”中核对整单金额。
 */
export function isFreightOnlyPricingPending(revisions: ReadonlyArray<{ status: string; source: string }>): boolean {
  const confirmed = revisions.findIndex((revision) => revision.status !== OrderPricingStatus.PENDING_ADMIN_CONFIRMATION);
  const pending = confirmed < 0 ? revisions : revisions.slice(0, confirmed);
  return pending.length > 0 && pending.every((revision) => revision.source === SF_COLLECT_PENDING_SOURCE);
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

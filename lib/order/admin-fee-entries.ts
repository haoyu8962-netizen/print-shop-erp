import { OrderSettlementType, OrderStatus } from '../../generated/prisma/enums';
import { isFulfillmentPricingStatus } from './fulfillment-pricing-policy';
import { ORDER_PRICING_STATUS, isOrderPricingReviewAllowedStatus } from './pricing-status';
import { orderBillsLogistics } from './settlement';

type AdminOrderFeeFacts = {
  status: string;
  purpose?: string | null;
  settlementType?: string | null;
  pricingStatus?: string | null;
  /** 未提交草稿为 0；看不到金额的视图传 null。 */
  priceRevision?: number | null;
  hasLogisticsRows: boolean;
};

const CLOSED_STATUSES: readonly string[] = [OrderStatus.SETTLED, OrderStatus.FINISHED, OrderStatus.CANCELLED];

/**
 * 管理员工单详情与编辑页共用的收费入口：打样只开放整单核价，寄样只核对物流费用，
 * 普通外部销售单才维护版费与附加费用。保存时仍以 lib/order/commercial-details.ts、
 * pricing-review.ts、fulfillment-pricing.ts 的校验为准。
 */
export function adminOrderFeeEntries(order: AdminOrderFeeFacts) {
  const purpose = order.purpose ?? 'STANDARD';
  const settlementType = order.settlementType ?? null;
  const pricingPending = order.pricingStatus === ORDER_PRICING_STATUS.PENDING_ADMIN_CONFIRMATION;
  const billsLogistics = settlementType !== null && orderBillsLogistics({
    settlementType: settlementType as OrderSettlementType,
    purpose,
    hasLogisticsRows: order.hasLogisticsRows,
  });
  const commercialEligible =
    purpose === 'STANDARD' &&
    settlementType === OrderSettlementType.EXTERNAL_SALES &&
    !CLOSED_STATUSES.includes(order.status);
  // 整单费用和制版明细按价格版本保存，草稿首次提交生成报价前没有可用的价格版本。
  const awaitingFirstQuote = commercialEligible && order.priceRevision === 0;
  return {
    pricingPending,
    billsLogistics,
    commercialDetails: commercialEligible && !awaitingFirstQuote,
    commercialDetailsAfterSubmit: awaitingFirstQuote,
    pricingReview:
      settlementType !== null &&
      settlementType !== OrderSettlementType.NO_CHARGE &&
      (pricingPending || purpose === 'PROOF') &&
      isOrderPricingReviewAllowedStatus(order.status, purpose),
    fulfillmentReview: billsLogistics && isFulfillmentPricingStatus(order.status),
  };
}

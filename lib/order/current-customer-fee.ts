import {
  OrderCustomerChargeStatus,
  OrderItemQuoteDisposition,
  OrderQuotedFeeCompleteness,
  OrderStatus,
} from '../../generated/prisma/enums';
import { selectOrderCustomerFee, type OrderCustomerFeeSource } from './customer-fee';
import { isAwaitingFactoryConfirmation } from './factory-confirmation-preflight';
import { isFulfillmentPricingPending } from './fulfillment-pricing-policy';

type FeeOrder = {
  status: OrderStatus;
  settlementType: string;
  pricingStatus: string;
  totalAmount: unknown;
  quotedFee: unknown;
  confirmedFee: unknown;
  settledFee: unknown;
  quotedFeeCompleteness: OrderQuotedFeeCompleteness | null;
  items: ReadonlyArray<{ quoteDisposition: OrderItemQuoteDisposition | null }>;
  customerCharges: ReadonlyArray<{ status: OrderCustomerChargeStatus }>;
};

/** PENDING 为未报价或待核价，INCOMPLETE 为报价不完整；两者都没有可用金额。 */
export type CurrentCustomerFee = {
  amount: string | null;
  source: OrderCustomerFeeSource | 'PENDING' | 'INCOMPLETE';
  estimated: boolean;
};

/** 费用未全部核定，保存的金额只是已知部分。 */
export function hasIncompleteCustomerFee(order: FeeOrder): boolean {
  if (order.confirmedFee !== null || order.settledFee !== null) return false;
  return order.quotedFeeCompleteness === OrderQuotedFeeCompleteness.EXCLUDES_MANUAL_ITEMS ||
    order.items.some((item) => item.quoteDisposition === OrderItemQuoteDisposition.MANUAL_PRICING_REQUIRED) ||
    order.customerCharges.some((charge) => charge.status === OrderCustomerChargeStatus.PENDING_AMOUNT);
}

/** 草稿还没有提交，没有任何报价。 */
export function isUnquotedDraft(order: Pick<FeeOrder, 'status' | 'quotedFee' | 'confirmedFee' | 'settledFee'>): boolean {
  return order.status === OrderStatus.DRAFT && order.quotedFee === null && order.confirmedFee === null && order.settledFee === null;
}

/** 工单列表和导出共用的当前金额：结算、确认、报价依次取用，费用未定时没有金额。 */
export function currentCustomerFee(order: FeeOrder): CurrentCustomerFee {
  const incomplete = hasIncompleteCustomerFee(order);
  if ((incomplete && isAwaitingFactoryConfirmation(order.status)) || isFulfillmentPricingPending(order) || isUnquotedDraft(order)) {
    return { amount: null, source: 'PENDING', estimated: false };
  }
  if (incomplete) return { amount: null, source: 'INCOMPLETE', estimated: false };
  const fee = selectOrderCustomerFee(order);
  // 已确认的合计仍可能含估算运费；结算金额不再变化。
  const estimated = fee.estimated || (fee.source !== 'SETTLED' &&
    order.customerCharges.some((charge) => charge.status === OrderCustomerChargeStatus.ESTIMATED));
  return { ...fee, estimated };
}

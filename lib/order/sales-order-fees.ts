import Decimal from 'decimal.js';
import { OrderCustomerChargeStatus, OrderPricingStatus, OrderStatus } from '../../generated/prisma/enums';
import { selectOrderCustomerFee } from './customer-fee';

type MoneyValue = { toString(): string };

export type SalesOrderFeeLine = {
  id: string;
  label: string;
  amount: string | null;
  estimated: boolean;
};

export type SalesOrderFees = {
  totalAmount: string;
  /** 合计对应的当前费用分项。 */
  feeLines: SalesOrderFeeLine[];
  /** 已按取消结算的工单保留的原报价，只供查看，不计入应付。 */
  originalFee: { amount: string; lines: SalesOrderFeeLine[] } | null;
};

type SalesOrderFeeSource = {
  status: OrderStatus;
  pricingStatus: OrderPricingStatus;
  processingAmount: MoneyValue;
  packagingAmount: MoneyValue;
  totalAmount: MoneyValue;
  quotedFee: MoneyValue | null;
  confirmedFee: MoneyValue | null;
  settledFee: MoneyValue | null;
  customerCharges: ReadonlyArray<{
    id: string;
    label: string;
    amount: MoneyValue | null;
    status: OrderCustomerChargeStatus;
  }>;
};

/** 销售详情与列表预览共用；取消结算的分项名称与月账单一致。 */
export function salesOrderFees(order: SalesOrderFeeSource): SalesOrderFees {
  const totalAmount = selectOrderCustomerFee(order).amount;
  const quoted = quotedFeeLines(order);
  if (order.settledFee == null) return { totalAmount, feeLines: quoted, originalFee: null };
  if (order.status !== OrderStatus.CANCELLED) {
    return { totalAmount, feeLines: quoted.map((line) => ({ ...line, estimated: false })), originalFee: null };
  }
  return {
    totalAmount,
    feeLines: [{ id: 'cancellation', label: '取消结算金额', amount: totalAmount, estimated: false }],
    originalFee: { amount: selectOrderCustomerFee({ ...order, settledFee: null }).amount, lines: quoted },
  };
}

function quotedFeeLines(order: SalesOrderFeeSource): SalesOrderFeeLine[] {
  const estimated = order.pricingStatus === OrderPricingStatus.PENDING_ADMIN_CONFIRMATION;
  const packaging = new Decimal(order.packagingAmount.toString());
  const processing = new Decimal(order.processingAmount.toString()).minus(packaging);
  return [
    ...(processing.isZero() ? [] : [{ id: 'processing', label: '款式加工费', amount: processing.toFixed(2), estimated }]),
    ...(packaging.isZero() ? [] : [{ id: 'packaging', label: '入袋加工费', amount: packaging.toFixed(2), estimated }]),
    ...order.customerCharges.map((charge) => ({
      id: charge.id,
      label: charge.label,
      amount: charge.amount === null ? null : new Decimal(charge.amount.toString()).toFixed(2),
      estimated: charge.status === OrderCustomerChargeStatus.ESTIMATED,
    })),
  ];
}

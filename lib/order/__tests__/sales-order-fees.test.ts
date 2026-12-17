import { describe, expect, it } from 'vitest';
import { OrderCustomerChargeStatus, OrderPricingStatus, OrderStatus } from '@/generated/prisma/enums';
import { salesOrderFees } from '../sales-order-fees';

const order = {
  status: OrderStatus.CONFIRMED as OrderStatus,
  pricingStatus: OrderPricingStatus.AUTO_CONFIRMED as OrderPricingStatus,
  processingAmount: '270.00',
  packagingAmount: '100.00',
  totalAmount: '283.30',
  quotedFee: '283.30' as string | null,
  confirmedFee: '283.30' as string | null,
  settledFee: null as string | null,
  customerCharges: [
    { id: 'shipping', label: '地址 1 · 快递费', amount: '10.30', status: OrderCustomerChargeStatus.ESTIMATED as OrderCustomerChargeStatus },
    { id: 'carton', label: '纸箱耗材', amount: '3.00', status: OrderCustomerChargeStatus.FINAL as OrderCustomerChargeStatus },
  ],
};
const quoted = [
  { id: 'processing', label: '款式加工费', amount: '170.00', estimated: false },
  { id: 'packaging', label: '入袋加工费', amount: '100.00', estimated: false },
  { id: 'shipping', label: '地址 1 · 快递费', amount: '10.30', estimated: true },
  { id: 'carton', label: '纸箱耗材', amount: '3.00', estimated: false },
];

describe('salesOrderFees', () => {
  it('未结算时列出当前报价分项和估算标记', () => {
    expect(salesOrderFees(order)).toEqual({ totalAmount: '283.30', feeLines: quoted, originalFee: null });
  });

  it('正常结算后分项不再标为估算', () => {
    const fees = salesOrderFees({ ...order, status: OrderStatus.SETTLED, settledFee: '283.30' });
    expect(fees).toEqual({ totalAmount: '283.30', feeLines: quoted.map((line) => ({ ...line, estimated: false })), originalFee: null });
  });

  it.each(['0.00', '156.00'])('取消结算 %s 元时只把结算金额算作应付，原报价单独保留', (settledFee) => {
    expect(salesOrderFees({ ...order, status: OrderStatus.CANCELLED, settledFee })).toEqual({
      totalAmount: settledFee,
      feeLines: [{ id: 'cancellation', label: '取消结算金额', amount: settledFee, estimated: false }],
      originalFee: { amount: '283.30', lines: quoted },
    });
  });

  it('取消时没有结算记录的工单不推算结算金额', () => {
    expect(salesOrderFees({ ...order, status: OrderStatus.CANCELLED })).toMatchObject({ totalAmount: '283.30', originalFee: null });
  });

  it('待定和待核价的分项保持原样，零金额分项不列出', () => {
    expect(salesOrderFees({ ...order, pricingStatus: OrderPricingStatus.PENDING_ADMIN_CONFIRMATION, packagingAmount: '0.00', confirmedFee: null,
      customerCharges: [{ id: 'plate', label: '制版费', amount: null, status: OrderCustomerChargeStatus.ESTIMATED }] }).feeLines).toEqual([
      { id: 'processing', label: '款式加工费', amount: '270.00', estimated: true },
      { id: 'plate', label: '制版费', amount: null, estimated: true },
    ]);
  });
});

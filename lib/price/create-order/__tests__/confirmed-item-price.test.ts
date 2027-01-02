import { describe, expect, it } from 'vitest';
import { quoteCreateOrderItem } from '../item-quote';
import type { CreateOrderPriceSnapshot, CreateOrderQuoteItemInput } from '../types';

const snapshot = {
  partial: { blankUnitPrices: [], machineFee: { perPassBelowQuantity: 1000, fixedFeePerPass: '0', perPiecePerPass: '0' } },
  full: { unitPrices: [], basePapers: [], paperSurcharges: [],
    secondColorUnitSurcharge: null, westEnvelopeUnitSurcharge: null, specialEffects: [] },
} as unknown as CreateOrderPriceSnapshot;
const item: CreateOrderQuoteItemInput = {
  itemKey: 'item-1', fig: 1, craft: 'FULL', paperType: '珠光纸', paperWeightGsm: 160, specification: '90.5×165', pricingGroup: 'LARGE',
  productStructure: 'STANDARD_ENVELOPE', quantity: 1201, frontColors: ['哑金'], backColors: [],
  configuration: { paper: 'CATALOG', paperWeight: 'CATALOG', specification: 'RESIZED', craft: 'CATALOG' },
};
const confirmedPrice = { unitPrice: '0.4555', fixedFee: '30.00', reason: '重新议价' };

describe('改尺寸款的人工核定单价', () => {
  it('没有核定单价时仍须人工核价', () => {
    expect(quoteCreateOrderItem(item, snapshot)).toMatchObject({ status: 'MANUAL_PRICING_REQUIRED', amount: null });
  });

  it('按核定单价计算，缺少档位价和纸张加价也可以采用；单价部分先四舍五入到分再加固定费用', () => {
    expect(quoteCreateOrderItem({ ...item, confirmedPrice }, snapshot)).toMatchObject({ status: 'QUOTED', unitPrice: '0.4555', amount: '577.06', manualReasons: [], errors: [] });
  });

  it('没有改尺寸的款式不采用', () => {
    const configuration = { ...item.configuration, specification: 'CATALOG' as const };
    expect(quoteCreateOrderItem({ ...item, configuration, confirmedPrice }, snapshot)).toMatchObject({ status: 'MANUAL_PRICING_REQUIRED', amount: null });
  });

  it('小计超出允许范围时拒绝', () => {
    expect(quoteCreateOrderItem({ ...item, quantity: 9_999_999, confirmedPrice: { ...confirmedPrice, unitPrice: '999999' } }, snapshot)).toMatchObject({ status: 'INVALID_INPUT', amount: null });
  });
});

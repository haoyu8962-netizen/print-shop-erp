import { describe, expect, it } from 'vitest';
import { adminOrderFeeEntries } from '../admin-fee-entries';

const base = { settlementType: 'EXTERNAL_SALES', pricingStatus: 'ADMIN_CONFIRMED', hasLogisticsRows: true };

describe('adminOrderFeeEntries', () => {
  it('待核价打样只开放整单核价，不维护版费、不核对物流费用', () => {
    expect(adminOrderFeeEntries({ ...base, status: 'PENDING_FACTORY', purpose: 'PROOF', pricingStatus: 'PENDING_ADMIN_CONFIRMATION' }))
      .toEqual({ pricingPending: true, billsLogistics: false, commercialDetails: false, commercialDetailsAfterSubmit: false, pricingReview: true, fulfillmentReview: false });
  });

  it('已确认打样在生产中仍可调整整单总价，完工发货后不再开放', () => {
    expect(adminOrderFeeEntries({ ...base, status: 'CONFIRMED', purpose: 'PROOF' }).pricingReview).toBe(true);
    expect(adminOrderFeeEntries({ ...base, status: 'COMPLETED', purpose: 'PROOF' }).pricingReview).toBe(true);
    expect(adminOrderFeeEntries({ ...base, status: 'SHIPPED', purpose: 'PROOF' }).pricingReview).toBe(false);
  });

  it('寄样品只核对物流费用，不维护版费与附加费用', () => {
    expect(adminOrderFeeEntries({ ...base, status: 'PACKING', purpose: 'SAMPLE_SHIPMENT', pricingStatus: 'AUTO_CONFIRMED' }))
      .toEqual({ pricingPending: false, billsLogistics: true, commercialDetails: false, commercialDetailsAfterSubmit: false, pricingReview: false, fulfillmentReview: true });
  });

  it('普通外部销售单维护版费，待核价时开放核价，已确认后只在生产中核对物流费用', () => {
    expect(adminOrderFeeEntries({ ...base, status: 'PENDING_FACTORY', purpose: null, pricingStatus: 'PENDING_ADMIN_CONFIRMATION' }))
      .toEqual({ pricingPending: true, billsLogistics: true, commercialDetails: true, commercialDetailsAfterSubmit: false, pricingReview: true, fulfillmentReview: false });
    expect(adminOrderFeeEntries({ ...base, status: 'CONFIRMED', purpose: 'STANDARD' }))
      .toMatchObject({ commercialDetails: true, pricingReview: false, fulfillmentReview: true });
    expect(adminOrderFeeEntries({ ...base, status: 'SETTLED', purpose: 'STANDARD' }).commercialDetails).toBe(false);
  });

  it('免费重做单和看不到结算方式的视图不开放收费入口', () => {
    expect(adminOrderFeeEntries({ ...base, status: 'PENDING_FACTORY', settlementType: 'NO_CHARGE', pricingStatus: 'PENDING_ADMIN_CONFIRMATION', hasLogisticsRows: false }))
      .toMatchObject({ commercialDetails: false, pricingReview: false, billsLogistics: false });
    expect(adminOrderFeeEntries({ status: 'CONFIRMED', settlementType: null, pricingStatus: null, hasLogisticsRows: false }))
      .toEqual({ pricingPending: false, billsLogistics: false, commercialDetails: false, commercialDetailsAfterSubmit: false, pricingReview: false, fulfillmentReview: false });
  });

  it('未提交草稿还没有价格版本，整单费用改为提示提交后再添加', () => {
    expect(adminOrderFeeEntries({ ...base, status: 'DRAFT', purpose: 'STANDARD', pricingStatus: 'AUTO_CONFIRMED', priceRevision: 0 }))
      .toMatchObject({ commercialDetails: false, commercialDetailsAfterSubmit: true });
    expect(adminOrderFeeEntries({ ...base, status: 'PENDING_FACTORY', purpose: 'STANDARD', priceRevision: 1 }))
      .toMatchObject({ commercialDetails: true, commercialDetailsAfterSubmit: false });
    expect(adminOrderFeeEntries({ ...base, status: 'DRAFT', purpose: 'PROOF', priceRevision: 0 }))
      .toMatchObject({ commercialDetails: false, commercialDetailsAfterSubmit: false });
  });
});

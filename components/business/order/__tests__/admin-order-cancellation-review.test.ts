import { describe, expect, it } from 'vitest';
import type { CancellationSettlementReference } from '@/lib/order/change-request';
import { cancellationReviewIssue, initialSettlementFee, reviewProducedItems } from '../admin-order-cancellation-review';

const preview: CancellationSettlementReference = {
  referenceSettleFee: '100.10',
  calculation: 'CURRENT_PUBLISHED_ENGINE_V1',
  components: { itemProcessing: '100.10', bagging: '0.00', carton: '0.00', preservedManualCharges: '0.00', shipping: '0.00' },
  allocation: [{ orderItemId: 'item-1', producedQty: 100 }],
  priceVersions: { processing: null, logistics: null },
};
const ready = { producedQuantity: 100, totalQuantity: 1000, preview, previewQuantity: 100, finalFee: '100.10', adjustmentReason: '' };

describe('cancellation review before confirmation', () => {
  it('requires a successful preview for the exact current quantity', () => {
    expect(cancellationReviewIssue({ ...ready, preview: null })).toContain('计算参考价');
    expect(cancellationReviewIssue({ ...ready, previewQuantity: 99 })).toContain('当前已产数量');
    expect(cancellationReviewIssue(ready)).toBeNull();
  });
  it('requires an explicit valid final amount and treats equivalent decimal text as unchanged', () => {
    for (const finalFee of ['', '-1', '1e2', '100.101', '10000000000.00']) {
      expect(cancellationReviewIssue({ ...ready, finalFee }), finalFee).toContain('最终结算金额');
    }
    expect(cancellationReviewIssue({ ...ready, finalFee: '100.1' })).toBeNull();
    expect(cancellationReviewIssue({ ...ready, finalFee: '100.11' })).toContain('调整原因');
    expect(cancellationReviewIssue({ ...ready, finalFee: '100.11', adjustmentReason: '客户确认差额' })).toBeNull();
  });
  it('allows explicitly reviewed zero-production cancellation', () => {
    expect(cancellationReviewIssue({ ...ready, producedQuantity: 0, previewQuantity: 0, preview: { ...preview, referenceSettleFee: '0.00', calculation: 'ZERO_PRODUCTION' }, finalFee: '0.00' })).toBeNull();
  });
  it('打样部分完工不预填金额，并要求金额与核定依据同时存在', () => {
    const total: CancellationSettlementReference = { ...preview, referenceSettleFee: '88.00', calculation: 'PROOF_ORDER_TOTAL_V1' };
    const partial: CancellationSettlementReference = { ...total, calculation: 'PROOF_PARTIAL_MANUAL_V1' };
    expect([initialSettlementFee(total), initialSettlementFee(partial)]).toEqual(['88.00', '']);
    expect(cancellationReviewIssue({ ...ready, preview: total, finalFee: '88.00' })).toBeNull();
    expect(cancellationReviewIssue({ ...ready, preview: partial, finalFee: '' })).toContain('请核定最终结算金额');
    expect(cancellationReviewIssue({ ...ready, preview: partial, finalFee: '88.00' })).toContain('核定依据');
    expect(cancellationReviewIssue({ ...ready, preview: partial, finalFee: '44.00', adjustmentReason: '完成一半' })).toBeNull();
  });
  it('混装不能换算包装数量时不预填金额，金额与参考价相同也要填写依据', () => {
    const mixed: CancellationSettlementReference = { ...preview, calculation: 'MIXED_PACKAGING_MANUAL_V1' };
    expect(initialSettlementFee(mixed)).toBe('');
    expect(cancellationReviewIssue({ ...ready, preview: mixed, finalFee: '' })).toContain('混装各款已产数量不能换算包装数量，请核定');
    expect(cancellationReviewIssue({ ...ready, preview: mixed })).toContain('核定依据');
    expect(cancellationReviewIssue({ ...ready, preview: mixed, adjustmentReason: '现场清点' })).toBeNull();
  });
  it('减免大于已产费用时不预填金额，必须填写金额和依据', () => {
    const negative: CancellationSettlementReference = { ...preview, referenceSettleFee: '0.00', calculation: 'REDUCTION_EXCEEDS_MANUAL_V1' };
    expect(initialSettlementFee(negative)).toBe('');
    expect(cancellationReviewIssue({ ...ready, preview: negative, finalFee: '' })).toContain('减免大于已产费用，请核定最终结算金额');
    expect(cancellationReviewIssue({ ...ready, preview: negative, finalFee: '0.00' })).toContain('核定依据');
    expect(cancellationReviewIssue({ ...ready, preview: negative, finalFee: '0.00', adjustmentReason: '与客户核定' })).toBeNull();
  });
  it('逐款数量须为计划以内的整数且合计一致，批准时须写明清点依据', () => {
    const items = [
      { id: 'a', sequence: 1, fig: null, name: '福字', specification: null, quantity: 500 },
      { id: 'b', sequence: 2, fig: null, name: '喜字', specification: null, quantity: 496 },
    ];
    for (const value of ['', '-1', '1.5', '497']) {
      expect(reviewProducedItems(items, { a: '245', b: value }, 490).issue, value).toBe('请填写 #2 喜字 的已产数量，0–496 之间的整数。');
    }
    expect(reviewProducedItems(items, { a: '245', b: '244' }, 490).issue).toBe('逐款合计 489 个，须与已产数量 490 个一致。');
    expect(reviewProducedItems(items, { a: '245', b: '245' }, 490)).toEqual({
      issue: null, producedItems: [{ orderItemId: 'a', producedQty: 245 }, { orderItemId: 'b', producedQty: 245 }],
    });
    const counted = { ...ready, preview: { ...preview, allocationBasis: 'COUNTED' as const } };
    expect(cancellationReviewIssue({ ...counted, itemsIssue: '逐款合计不一致' })).toBe('逐款合计不一致');
    expect(cancellationReviewIssue(counted)).toContain('清点依据');
    expect(cancellationReviewIssue({ ...counted, note: '现场清点' })).toBeNull();
  });
  it('rejects quantity outside the order before approving', () => {
    for (const producedQuantity of [null, -1, 1.5, 1001, Number.NaN]) {
      expect(cancellationReviewIssue({ ...ready, producedQuantity })).toContain('已产数量');
    }
  });
});

import { describe, expect, it } from 'vitest';
import { EMPTY_SAMPLE_FORM } from '@/components/business/order/sample-order-types';
import { parseSampleDraft } from '../sample-draft';

const SUBMISSION_ID = '0f0f7f3e-5f0c-4b52-9a39-5a3d5f0f6a11';

const item = {
  fig: 1,
  pack: 1,
  name: '外盒',
  productId: 'product-1',
  pricingRoute: 'CUSTOM_SINGLE_FLAT_FOIL',
  specification: '220 × 110 mm',
  customSizeRequested: true,
  actualWidthMm: 88,
  actualHeightMm: null,
  paperType: '胶版纸',
  paperWeightGsm: 120,
  quantity: 0,
  crafts: ['foil'],
  frontFoilColors: ['哑金'],
  backFoilColors: [],
  foilColors: ['哑金'],
  foilTechnique: 'FLAT',
  printColors: [],
  lamination: 'NONE',
};
const context = {
  customName: '样品',
  packageRequirement: null,
  externalSalesUserId: 'sales-1',
  promisedDate: null,
  isUrgent: true,
  expressCode: null,
};
const draft = (overrides: Record<string, unknown> = {}) => JSON.stringify({
  purpose: 'PROOF', item, form: { ...EMPTY_SAMPLE_FORM, receiverName: '张三' }, draft: null, context, submissionId: SUBMISSION_ID, ...overrides,
});

describe('parseSampleDraft', () => {
  it('没填完的尺寸和数量原样恢复', () => {
    const restored = parseSampleDraft(draft());
    expect(restored).toMatchObject({ purpose: 'PROOF', form: { receiverName: '张三' }, submissionId: SUBMISSION_ID, loss: null });
    expect(restored?.item).toMatchObject({
      pricingRoute: 'CUSTOM_SINGLE_FLAT_FOIL', customSizeRequested: true, actualWidthMm: 88, actualHeightMm: null, quantity: 0, frontFoilColors: ['哑金'],
    });
    expect(restored?.context).toMatchObject({ externalSalesUserId: 'sales-1', isUrgent: true });
  });

  it.each([
    ['列表字段缺损', { ...item, crafts: null }],
    ['工单类型已停用', { ...item, pricingRoute: 'LEGACY' }],
    ['款式缺失', undefined],
  ])('%s时保留其他内容并说明款式无法恢复', (_name, broken) => {
    expect(parseSampleDraft(draft({ item: broken }))).toMatchObject({ item: null, form: { receiverName: '张三' }, loss: 'item' });
  });

  it('寄样品和已保存的打样不需要款式', () => {
    expect(parseSampleDraft(draft({ purpose: 'SAMPLE_SHIPMENT', item: null }))).toMatchObject({ item: null, loss: null });
    expect(parseSampleDraft(draft({ item: null, draft: { orderId: 'order-1', itemIds: ['item-1'] } })))
      .toMatchObject({ draft: { orderId: 'order-1', itemIds: ['item-1'] }, loss: null });
  });

  it('某一项收件附加内容不合格时只忽略这一项', () => {
    expect(parseSampleDraft(draft({ context: { ...context, expressCode: '长'.repeat(40) } }))?.context)
      .toMatchObject({ externalSalesUserId: 'sales-1', isUrgent: true, expressCode: null });
  });

  it('已保存工单的编号或建单编号格式不对时忽略', () => {
    expect(parseSampleDraft(draft({ draft: { orderId: 'order-1', itemIds: [1] }, submissionId: 'not-a-uuid' })))
      .toMatchObject({ draft: null, submissionId: null });
  });

  it.each([
    ['不是完整的 JSON', '{'],
    ['不是对象', '[]'],
    ['用途未知', draft({ purpose: 'STANDARD' })],
    ['表单字段类型不对', draft({ form: { ...EMPTY_SAMPLE_FORM, receiverName: 3 } })],
  ])('%s时整份无法恢复', (_name, raw) => {
    expect(parseSampleDraft(raw)).toBeNull();
  });
});

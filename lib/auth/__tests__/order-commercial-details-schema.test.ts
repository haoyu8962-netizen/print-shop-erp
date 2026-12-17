import { describe, expect, it } from 'vitest';
import {
  saveOrderManualChargeSchema,
  saveOrderPlateDetailSchema,
} from '@/lib/auth/schemas';

describe('structured order commercial detail schemas', () => {
  it('requires approval information for a signed adjustment', () => {
    const missingApproval = saveOrderManualChargeSchema.safeParse({
      orderId: 'order-1',
      chargeId: null,
      expectedPriceRevision: 2,
      categoryCode: 'APPROVED_ADJUSTMENT',
      description: '折让',
      amount: '-20.00',
      reason: '交期延误',
      approvalReference: '',
    });
    expect(missingApproval.success).toBe(false);

    const valid = saveOrderManualChargeSchema.safeParse({
      orderId: 'order-1',
      chargeId: null,
      expectedPriceRevision: '2',
      categoryCode: 'APPROVED_ADJUSTMENT',
      description: '折让',
      amount: '-20.00',
      reason: '交期延误',
      approvalReference: '审批单 AP-1',
    });
    expect(valid.success).toBe(true);
  });

  it('never accepts a negative sample or other packaging fee', () => {
    for (const categoryCode of ['SAMPLE_FEE', 'OTHER_PACKAGING_FEE']) {
      expect(
        saveOrderManualChargeSchema.safeParse({
          orderId: 'order-1',
          chargeId: null,
          expectedPriceRevision: 2,
          categoryCode,
          description: '收费',
          amount: '-0.01',
          reason: '测试',
          approvalReference: null,
        }).success,
      ).toBe(false);
    }
  });

  it('normalizes a valid multi-line plate input without trusting amount', () => {
    const parsed = saveOrderPlateDetailSchema.parse({
      orderId: 'order-1',
      orderItemId: 'item-1',
      plateDetailId: null,
      expectedPriceRevision: '3',
      name: '烫金版',
      plateGroupId: ' PG-1 ',
      specification: '80 × 50 mm',
      quantity: '2',
      unitPrice: '17.50',
      remark: '',
      amount: '999999.00',
    });
    expect(parsed).toMatchObject({
      expectedPriceRevision: 3,
      plateGroupId: 'PG-1',
      quantity: 2,
      unitPrice: '17.50',
      remark: null,
    });
    expect(parsed).not.toHaveProperty('amount');
  });

  it('制版单价以收费明细能保存的 99,999,999.99 元为上限', () => {
    const parse = (unitPrice: string) => saveOrderPlateDetailSchema.safeParse({
      orderId: 'order-1', orderItemId: 'item-1', plateDetailId: null, expectedPriceRevision: 3,
      name: '烫金版', plateGroupId: null, specification: null, quantity: 1, unitPrice, remark: null,
    });
    const messages = (unitPrice: string) => parse(unitPrice).error?.issues.map((issue) => [issue.path.join('.'), issue.message]);

    expect(parse('99999999.99').data?.unitPrice).toBe('99999999.99');
    expect(parse('0').success).toBe(true);
    for (const value of ['100000000', '100000000.00', '9999999999.99', '10000000000']) {
      expect(messages(value)).toEqual([['unitPrice', '制版单价不能超过 99,999,999.99 元']]);
    }
    expect(messages(' ')).toEqual([['unitPrice', '请填写金额']]);
    for (const value of ['abc', '1.005', '-1', '1e3']) {
      expect(messages(value)).toEqual([['unitPrice', '制版单价须为非负数，小数最多 2 位']]);
    }
  });
});

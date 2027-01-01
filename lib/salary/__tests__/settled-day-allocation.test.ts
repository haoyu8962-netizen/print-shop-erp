import { describe, expect, it } from 'vitest';
import { originalCommission, settledAllocationBaseline, settledAllocationIncrease } from '../settled-day-allocation';

// 业主 2026-12-04 规则 4：日结锁定后补登协作提成，只能在已计基线之上增加，增加部分另记待补发。
describe('originalCommission', () => {
  it.each([null, 'x', [], {}, { lateCommissionAmount: null }, { lateCommissionAmount: '-1' }, { lateCommissionAmount: 'NaN' },
    { lateCommissionAmount: '' }, { lateCommissionAmount: ' ' }, { lateCommissionAmount: '待定' }, { expectedAmount: '' }])('未知金额 %j 返回 null', value => {
    expect(originalCommission(value)).toBeNull();
  });
  it('读取补登记金额与关闭前的原始证据', () => {
    expect(originalCommission({ lateCommissionAmount: '60' })).toBe('60.00');
    expect(originalCommission({ originalEvidence: { lateCommissionAmount: '12.5' } })).toBe('12.50');
  });
  // 规则 4 复核：无日薪保底的旧补登记证据只有 { expectedAmount, paidAmount }，此时补发额即原提成。
  it('无日薪保底的旧证据以补发额为原提成；带计算口径的证据不回落', () => {
    expect(originalCommission({ expectedAmount: '60', paidAmount: '0' })).toBe('60.00');
    expect(originalCommission({ originalEvidence: { expectedAmount: '7', paidAmount: '0' } })).toBe('7.00');
    expect(originalCommission({ expectedAmount: null, paidAmount: '0' })).toBeNull();
    expect(originalCommission({ expectedAmount: '20.00', paidAmount: '0', calculation: 'DAILY_MINIMUM_INCREMENT' })).toBeNull();
    expect(originalCommission({ expectedAmount: '20.00', paidAmount: '0', lateCommissionAmount: null })).toBeNull();
  });
});

describe('settledAllocationBaseline', () => {
  const corrected = { correction: { notActuallyProduced: true } };
  it('已结算工资行即基线（含撤销误登记保留的 0 元）', () => {
    expect(settledAllocationBaseline({ wage: { amount: '5', settlementId: 's', snapshot: {} }, ownerReview: null, priorSupplements: [] })).toBe('5.00');
    expect(settledAllocationBaseline({ wage: { amount: '0', settlementId: 's', snapshot: corrected }, ownerReview: null, priorSupplements: [] })).toBe('0.00');
  });
  it('误登记更正后同日另有补登记时，以补登记的提成为基线；正常工资行仍以工资行为准', () => {
    const ownerReview = { status: 'WAGES_DUE', evidence: { lateCommissionAmount: '200' } };
    expect(settledAllocationBaseline({ wage: { amount: '0', settlementId: 's', snapshot: corrected }, ownerReview, priorSupplements: ['30'] })).toBe('230.00');
    expect(settledAllocationBaseline({ wage: { amount: '0', settlementId: 's', snapshot: corrected }, ownerReview: { status: 'WAGES_DUE', evidence: {} }, priorSupplements: [] })).toBeNull();
    expect(settledAllocationBaseline({ wage: { amount: '5', settlementId: 's', snapshot: {} }, ownerReview, priorSupplements: [] })).toBe('5.00');
  });
  it('未结算或待补价的工资行必须刷新后直接调整', () => {
    expect(() => settledAllocationBaseline({ wage: { amount: '5', settlementId: null, snapshot: {} }, ownerReview: null, priorSupplements: [] })).toThrow('刷新');
    expect(() => settledAllocationBaseline({ wage: { amount: null, settlementId: 's', snapshot: {} }, ownerReview: null, priorSupplements: [] })).toThrow('刷新');
  });
  it('负责人补登记待补发取原补登提成', () => {
    expect(settledAllocationBaseline({ wage: null, ownerReview: { status: 'WAGES_DUE', evidence: { lateCommissionAmount: '30' } }, priorSupplements: [] })).toBe('30.00');
    expect(settledAllocationBaseline({ wage: null, ownerReview: { status: 'DISMISSED', evidence: { originalEvidence: { lateCommissionAmount: '8' } } }, priorSupplements: [] })).toBe('8.00');
  });
  it('原补登提成未知时返回 null，不按 0 处理', () => {
    expect(settledAllocationBaseline({ wage: null, ownerReview: { status: 'WAGES_DUE', evidence: {} }, priorSupplements: [] })).toBeNull();
  });
  it.each(['OPEN', 'CONFLICT'])('历史生产待核对 %s 时拒绝', status => {
    expect(() => settledAllocationBaseline({ wage: null, ownerReview: { status, evidence: {} }, priorSupplements: [] })).toThrow('历史生产待核对');
  });
  it('没有任何已计金额时基线为 0，并累加此前的补发', () => {
    expect(settledAllocationBaseline({ wage: null, ownerReview: null, priorSupplements: [] })).toBe('0.00');
    expect(settledAllocationBaseline({ wage: null, ownerReview: { status: 'RESOLVED', evidence: {} }, priorSupplements: ['20', '3.5'] })).toBe('23.50');
    expect(settledAllocationBaseline({ wage: { amount: '5', settlementId: 's', snapshot: {} }, ownerReview: null, priorSupplements: ['20'] })).toBe('25.00');
  });
});

describe('settledAllocationIncrease', () => {
  it('低于基线拒绝，相等无需补发，高于基线返回差额', () => {
    expect(() => settledAllocationIncrease('5.00', '4.99')).toThrow('只能增加');
    expect(settledAllocationIncrease('5.00', '5')).toBeNull();
    expect(settledAllocationIncrease('5.00', '5.01')).toBe('0.01');
    expect(settledAllocationIncrease('0.00', '20')).toBe('20.00');
  });
});

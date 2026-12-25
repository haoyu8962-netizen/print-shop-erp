import { describe, expect, it } from 'vitest';
import { dailyMinimumEligibility as resolveEligibility, dailyMinimumPay, frozenPlannedLeaveExclusion, hasDailyMinimum, hasMinimumProduction, isPlannedCompletionSource, lateCommissionDifference, lateLeaveCommissionDifference, PLANNED_LEAVE_EXCLUSION, settlementAdjustmentLabel, settlementMinimumNote } from '../daily-minimum';

type EligibilityInput = Parameters<typeof resolveEligibility>[0];
const dailyMinimumEligibility = (input: Omit<EligibilityInput, 'production'> & Partial<Pick<EligibilityInput, 'production'>>) => resolveEligibility({ production: [], ...input });

describe('师傅每日保底', () => {
  it.each([['0', '100.00', '100.00'], ['99.99', '0.01', '100.00'], ['100', '0.00', '100.00'], ['100.01', '0.00', '100.01'], ['150', '0.00', '150.00']])('%s 元当日提成', (amount, topup, payable) => {
    expect(dailyMinimumPay(amount, '2026-10-06', true)).toEqual({ reportAmount: Number(amount).toFixed(2), adjustmentAmount: topup, payableAmount: payable, applies: true });
  });
  it('生效日前和没有发薪依据的日期不补足', () => {
    expect(dailyMinimumPay('15', '2026-10-05', true).payableAmount).toBe('15.00');
    expect(dailyMinimumPay('0', '2026-10-06', false).payableAmount).toBe('0.00');
  });
  it.each(['-1', 'NaN', 'Infinity', '0.001'])('拒绝无效提成 %s', amount => expect(() => dailyMinimumPay(amount, '2026-10-06', true)).toThrow('当日提成金额无效'));
  it.each([null, 'old', [], {}, { dailyMinimum: null }, { dailyMinimum: 'old' }, { dailyMinimum: [] }, { dailyMinimum: { applies: false } }])('旧快照没有保底标记 %j', value => {
    expect(hasDailyMinimum(value)).toBe(false);
    expect(settlementAdjustmentLabel(value)).toBe('调整');
  });
  it('新快照明确区分日薪补足', () => expect(settlementAdjustmentLabel({ dailyMinimum: { applies: true } })).toBe('日薪补足'));
  it('原报工被全额冲正、误登记被撤销后不以生产领日薪', () => {
    const report = { operation: { id: 'one' }, entryType: 'REPORT', reportedCompletedQty: '100', reversedBy: null };
    const reversal = { ...report, entryType: 'REVERSAL', reportedCompletedQty: '-100' };
    const reversed = { ...report, reversedBy: { id: 'reversal' } };
    expect(hasMinimumProduction([{ ...report, reportedCompletedQty: '0' }], [], '2026-10-06')).toBe(false);
    expect(hasMinimumProduction([{ ...report, entryType: 'ADJUSTMENT' }], [], '2026-10-06')).toBe(false);
    expect(hasMinimumProduction([reversal], [], '2026-10-06')).toBe(false);
    expect(hasMinimumProduction([reversed, reversal], [], '2026-10-06')).toBe(false);
    expect(hasMinimumProduction([reversed], [], '2026-10-06')).toBe(false);
    expect(hasMinimumProduction([report, reversal], [], '2026-10-06')).toBe(true);
    expect(hasMinimumProduction([report, { ...reversal, operation: { id: 'two' } }], [], '2026-10-06')).toBe(true);
    expect(hasMinimumProduction([], [{ job: { workDate: null, completedQty: null } }], '2026-10-06')).toBe(false);
    expect(hasMinimumProduction([], [{ job: { workDate: new Date('2026-10-06'), completedQty: '100' } }], '2026-10-06')).toBe(true);
    expect(hasMinimumProduction([], [{ snapshot: { correction: { notActuallyProduced: true } }, job: { workDate: new Date('2026-10-06'), completedQty: '100' } }], '2026-10-06')).toBe(false);
    expect(hasMinimumProduction([], [{ job: { workDate: new Date('2026-10-06'), completedQty: null } }], '2026-10-06')).toBe(false);
    expect(hasMinimumProduction([], [{ job: { workDate: new Date('2026-10-07'), completedQty: '100' } }], '2026-10-06')).toBe(false);
  });
  it('跨多笔补登记只补超出原日保底的增量', () => {
    expect(lateCommissionDifference('0', '100', '0', '60')).toBe('0.00');
    expect(lateCommissionDifference('0', '100', '60', '60')).toBe('20.00');
    expect(lateCommissionDifference('0', '100', '120', '30')).toBe('30.00');
    expect(lateCommissionDifference('120', '120', '0', '10')).toBe('10.00');
  });
});

// 业主 2026-12-04 规则 2：全天请假当天，只有管理员代登记（批量完成 / 确认发货）时不发日薪保底，提成照结。
describe('全天请假的代登记日不计日薪保底', () => {
  const day = '2026-12-04';
  const wage = (id: string, recordSource: string | null, extra: { snapshot?: unknown; completedQty?: string } = {}) =>
    ({ id, snapshot: extra.snapshot, job: { workDate: new Date(day), completedQty: extra.completedQty ?? '1000', recordSource } });
  const report = (qty: string) => ({ entryType: 'REPORT', reversedBy: null, reportedCompletedQty: qty });
  const none = { exclusion: null, excludedWageIds: [], excludedJobIds: [] };
  const base = { workDate: day, hasWorkAttendance: false, fullDayLeave: false, reports: [], wages: [] };
  it('非计件生产单独成立发薪依据，生效日前仍不发', () => {
    const production = [{ jobId: 'emboss', recordSource: 'WORKER_SCAN' }];
    expect(dailyMinimumEligibility({ ...base, production })).toEqual({ eligible: true, ...none });
    expect(dailyMinimumEligibility({ ...base, workDate: '2026-10-05', production })).toEqual({ eligible: false, ...none });
  });
  it('全天请假时非计件代登记不计保底，真实登记照发', () => {
    const planned = { jobId: 'planned', recordSource: 'ADMIN_BATCH' };
    expect(dailyMinimumEligibility({ ...base, fullDayLeave: true, wages: [wage('w1', 'SHIPMENT_AUTO')], production: [planned] }))
      .toEqual({ eligible: false, exclusion: 'FULL_DAY_LEAVE_PLANNED_COMPLETION_ONLY', excludedWageIds: ['w1'], excludedJobIds: ['planned'] });
    expect(dailyMinimumEligibility({ ...base, fullDayLeave: true, production: [planned, { jobId: 'real', recordSource: 'ADMIN_BACKFILL' }] })).toEqual({ eligible: true, ...none });
    expect(dailyMinimumEligibility({ ...base, fullDayLeave: true, production: [planned, { recordSource: null }] })).toEqual({ eligible: true, ...none });
  });
  it('只认批量完成和确认发货为代登记', () => {
    expect(['ADMIN_BATCH', 'SHIPMENT_AUTO'].map(isPlannedCompletionSource)).toEqual([true, true]);
    expect(['WORKER_SCAN', 'ADMIN_BACKFILL', 'QUANTITY_APPROVAL', 'HISTORICAL_REVIEW', null, undefined].map(isPlannedCompletionSource)).toEqual([false, false, false, false, false, false]);
  });
  it('保底生效日前一律不发', () => {
    expect(dailyMinimumEligibility({ workDate: '2026-10-05', hasWorkAttendance: true, fullDayLeave: false, reports: [], wages: [] })).toEqual({ eligible: false, ...none });
  });
  it('有出勤照发', () => {
    expect(dailyMinimumEligibility({ workDate: day, hasWorkAttendance: true, fullDayLeave: false, reports: [], wages: [] })).toEqual({ eligible: true, ...none });
  });
  it('没请假时代登记仍算有效生产', () => {
    expect(dailyMinimumEligibility({ workDate: day, hasWorkAttendance: false, fullDayLeave: false, reports: [], wages: [wage('w1', 'ADMIN_BATCH')] })).toEqual({ eligible: true, ...none });
  });
  it('规则生效日前的请假日不追溯', () => {
    expect(dailyMinimumEligibility({ workDate: '2026-11-01', hasWorkAttendance: false, fullDayLeave: true, reports: [],
      wages: [{ ...wage('w1', 'ADMIN_BATCH'), job: { workDate: new Date('2026-11-01'), completedQty: '1000', recordSource: 'ADMIN_BATCH' } }] })).toEqual({ eligible: true, ...none });
  });
  it.each(['ADMIN_BATCH', 'SHIPMENT_AUTO'])('全天请假且当天只有 %s 代登记：不发保底并留排除证据', source => {
    expect(dailyMinimumEligibility({ workDate: day, hasWorkAttendance: false, fullDayLeave: true, reports: [], wages: [wage('w1', source)] }))
      .toEqual({ eligible: false, exclusion: 'FULL_DAY_LEAVE_PLANNED_COMPLETION_ONLY', excludedWageIds: ['w1'], excludedJobIds: [] });
  });
  it.each(['WORKER_SCAN', 'ADMIN_BACKFILL', 'QUANTITY_APPROVAL', 'HISTORICAL_REVIEW'])('全天请假但另有 %s 真实登记：照发', source => {
    expect(dailyMinimumEligibility({ workDate: day, hasWorkAttendance: false, fullDayLeave: true, reports: [], wages: [wage('w1', 'ADMIN_BATCH'), wage('w2', source)] })).toEqual({ eligible: true, ...none });
  });
  it('全天请假但旧报工数量大于 0：照发', () => {
    expect(dailyMinimumEligibility({ workDate: day, hasWorkAttendance: false, fullDayLeave: true, reports: [report('5')], wages: [wage('w1', 'ADMIN_BATCH')] })).toEqual({ eligible: true, ...none });
  });
  it('全天请假且代登记已更正为未生产：本就不发，不记排除', () => {
    expect(dailyMinimumEligibility({ workDate: day, hasWorkAttendance: false, fullDayLeave: true, reports: [],
      wages: [wage('w1', 'ADMIN_BATCH', { snapshot: { correction: { notActuallyProduced: true } } })] })).toEqual({ eligible: false, ...none });
  });
  it('补登记跨越请假保底：只有真实登记才触发保底', () => {
    expect(lateLeaveCommissionDifference('60', '0', '30', '100', false, true)).toBe('40.00');
    expect(lateLeaveCommissionDifference('60', '0', '30', '100', false, false)).toBe('30.00');
    expect(lateLeaveCommissionDifference('60', '50', '30', '100', true, true)).toBe('30.00');
    expect(lateLeaveCommissionDifference('0', '0', '20', '100', false, true)).toBe('100.00');
  });
  it.each([null, [], 'old', { dailyMinimum: [] }, { dailyMinimum: null }, { dailyMinimum: { applies: false } },
    { dailyMinimum: { exclusion: 'OTHER', amount: '100.00' } }, { dailyMinimum: { exclusion: PLANNED_LEAVE_EXCLUSION.code, amount: 100 } }])('冻结快照没有规则 2 证据 %j', snapshot => {
    expect(frozenPlannedLeaveExclusion(snapshot)).toBeNull();
    expect(settlementMinimumNote(snapshot)).toBeNull();
  });
  it('冻结快照带规则 2 证据', () => {
    const snapshot = { dailyMinimum: { applies: false, amount: '100.00', exclusion: PLANNED_LEAVE_EXCLUSION.code } };
    expect(frozenPlannedLeaveExclusion(snapshot)).toEqual({ amount: '100.00' });
    expect(settlementMinimumNote(snapshot)).toBe('当天全天请假，代登记只计提成、不计日薪保底');
  });
});

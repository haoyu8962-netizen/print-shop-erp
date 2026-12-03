import Decimal from 'decimal.js';
import { describe, expect, it, vi } from 'vitest';
import type { Prisma } from '@/generated/prisma/client';
import { lateDailyMinimumEvidence } from '../late-daily-minimum';

const settlement = { id: 's', snapshot: { dailyMinimum: { applies: true } }, reportAmount: '0', payableAmount: '100' };
function setup(evidence: Prisma.JsonValue[] = [], sources: (string | null)[] = [], supplements: { commissionAmount: string; recordSource?: string }[] = []) {
  const findMany = vi.fn().mockResolvedValue(evidence.map((evidence, index) => ({ evidence, job: { recordSource: sources[index] ?? 'ADMIN_BACKFILL' } })));
  const supplementFindMany = vi.fn().mockResolvedValue(supplements.map(row => ({ commissionAmount: new Decimal(row.commissionAmount), job: { recordSource: row.recordSource ?? 'ADMIN_BACKFILL' } })));
  const tx = { productionFactReview: { findMany }, productionWageSupplement: { findMany: supplementFindMany } } as unknown as Prisma.TransactionClient;
  return { tx, findMany, supplementFindMany };
}
describe('已结算日期补登记', () => {
  it('没有日薪的旧结算保持原补发额', async () => {
    const { tx, findMany } = setup();
    expect(await lateDailyMinimumEvidence(tx, { workerId: 'w', workDate: new Date(), jobId: 'j', recordSource: 'ADMIN_BACKFILL', amount: '60', settlement: { ...settlement, snapshot: {} } })).toEqual({ lateCommissionAmount: '60', expectedAmount: '60', paidAmount: '0', calculation: 'NO_DAILY_MINIMUM' });
    expect(findMany).not.toHaveBeenCalled();
  });
  it('已关闭的首笔补登记仍消耗保底余额', async () => {
    const { tx } = setup([{ originalEvidence: { lateCommissionAmount: '60' } }]);
    expect(await lateDailyMinimumEvidence(tx, { workerId: 'w', workDate: new Date(), jobId: 'j', recordSource: 'ADMIN_BACKFILL', amount: '60', settlement })).toMatchObject({ expectedAmount: '20.00', lateCommissionAmount: '60', earlierLateCommission: '60.00' });
  });
  it.each([null, {}, [], { lateCommissionAmount: null }, { lateCommissionAmount: '-1' }])('前笔金额未知时不误算为零 %j', async evidence => {
    const { tx } = setup([evidence]);
    expect(await lateDailyMinimumEvidence(tx, { workerId: 'w', workDate: new Date(), jobId: 'j', recordSource: 'ADMIN_BACKFILL', amount: '60', settlement })).toMatchObject({ expectedAmount: null, manualReviewRequired: true });
  });
  it('本笔金额未知保留人工核定', async () => {
    const { tx } = setup();
    expect(await lateDailyMinimumEvidence(tx, { workerId: 'w', workDate: new Date(), jobId: 'j', recordSource: 'ADMIN_BACKFILL', amount: null, settlement })).toMatchObject({ expectedAmount: null, manualReviewRequired: true });
  });
  // 业主 2026-12-04 规则 2：冻结时因全天请假 + 仅代登记而未发保底，补真实登记后保底才生效。
  const leave = { id: 's', snapshot: { dailyMinimum: { applies: false, amount: '100.00', exclusion: 'FULL_DAY_LEAVE_PLANNED_COMPLETION_ONLY' } }, reportAmount: '60', payableAmount: '60' };
  it('请假冻结日补真实登记：按保底补足差额', async () => {
    const { tx } = setup();
    expect(await lateDailyMinimumEvidence(tx, { workerId: 'w', workDate: new Date(), jobId: 'j', recordSource: 'ADMIN_BACKFILL', amount: '30', settlement: leave }))
      .toMatchObject({ expectedAmount: '40.00', calculation: 'FULL_DAY_LEAVE_FLOOR_INCREMENT', floorBefore: false, floorAfter: true, earlierLateCommission: '0.00', manualReviewRequired: false });
  });
  it('请假冻结日补的仍是代登记：只补提成', async () => {
    const { tx } = setup();
    expect(await lateDailyMinimumEvidence(tx, { workerId: 'w', workDate: new Date(), jobId: 'j', recordSource: 'ADMIN_BATCH', amount: '30', settlement: leave }))
      .toMatchObject({ expectedAmount: '30.00', floorBefore: false, floorAfter: false });
  });
  it('请假冻结日此前已有真实补登：保底已消耗，只补提成', async () => {
    const { tx } = setup([{ lateCommissionAmount: '60' }], ['ADMIN_BACKFILL']);
    expect(await lateDailyMinimumEvidence(tx, { workerId: 'w', workDate: new Date(), jobId: 'j', recordSource: 'ADMIN_BACKFILL', amount: '30', settlement: leave }))
      .toMatchObject({ expectedAmount: '30.00', floorBefore: true, floorAfter: true, earlierLateCommission: '60.00' });
  });
  it('请假冻结日本笔金额未知：转人工核定', async () => {
    const { tx } = setup();
    expect(await lateDailyMinimumEvidence(tx, { workerId: 'w', workDate: new Date(), jobId: 'j', recordSource: 'ADMIN_BACKFILL', amount: null, settlement: leave }))
      .toMatchObject({ expectedAmount: null, manualReviewRequired: true, calculation: 'FULL_DAY_LEAVE_FLOOR_INCREMENT' });
  });
  // 业主 2026-12-04 规则 4：同日更早的协作待补发同样消耗保底余额。
  it('同日补登记与协作待补发合计抵扣保底', async () => {
    const { tx } = setup([{ lateCommissionAmount: '60' }], [], [{ commissionAmount: '20' }]);
    expect(await lateDailyMinimumEvidence(tx, { workerId: 'w', workDate: new Date(), jobId: 'j', recordSource: 'ADMIN_BACKFILL', amount: '30', settlement }))
      .toMatchObject({ earlierLateCommission: '80.00', expectedAmount: '10.00' });
  });
  it('排除本工单的核对记录，但不排除补发记录', async () => {
    const { tx, findMany, supplementFindMany } = setup();
    await lateDailyMinimumEvidence(tx, { workerId: 'w', workDate: new Date('2026-12-04'), jobId: 'j', recordSource: 'ADMIN_BACKFILL', amount: '30', settlement });
    expect(findMany.mock.calls[0][0].where).toMatchObject({ jobId: { not: 'j' } });
    expect(supplementFindMany.mock.calls[0][0].where).toEqual({ workerId: 'w', workDate: new Date('2026-12-04') });
  });
  it('不传工单时核对记录不加排除条件', async () => {
    const { tx, findMany } = setup();
    await lateDailyMinimumEvidence(tx, { workerId: 'w', workDate: new Date(), recordSource: 'ADMIN_BACKFILL', amount: '30', settlement });
    expect(findMany.mock.calls[0][0].where).not.toHaveProperty('jobId');
  });
  it('请假冻结日此前已有真实协作待补发：保底已消耗', async () => {
    const { tx } = setup([], [], [{ commissionAmount: '20', recordSource: 'WORKER_SCAN' }]);
    expect(await lateDailyMinimumEvidence(tx, { workerId: 'w', workDate: new Date(), jobId: 'j', recordSource: 'ADMIN_BACKFILL', amount: '30', settlement: leave }))
      .toMatchObject({ floorBefore: true, earlierLateCommission: '20.00', expectedAmount: '10.00' });
  });
});

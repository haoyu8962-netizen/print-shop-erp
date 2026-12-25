vi.mock('server-only', () => ({}));
import Decimal from 'decimal.js';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  PieceworkSettlementStatus,
  Role,
} from '../../../generated/prisma/enums';

const { dbMock, databaseClockNowMock, databaseNowMock } = vi.hoisted(() => ({
  databaseClockNowMock: vi.fn(),
  databaseNowMock: vi.fn(),
  dbMock: {
    attendance: { findMany: vi.fn() },
    pieceworkSettlement: {
      findUnique: vi.fn(),
      findFirst: vi.fn(),
      findMany: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
    },
    productionReport: { findMany: vi.fn() },
    productionProgressReport: { findMany: vi.fn().mockResolvedValue([]) },
    productionJob: { count: vi.fn().mockResolvedValue(0), findMany: vi.fn().mockResolvedValue([]) },
    productionFactReview: { count: vi.fn().mockResolvedValue(0) },
    productionWageSupplement: { findMany: vi.fn().mockResolvedValue([]) },
    productionWage: { findMany: vi.fn(), updateMany: vi.fn() },
    user: { findUnique: vi.fn() },
    businessAuditLog: { create: vi.fn() },
    $executeRaw: vi.fn(),
    $transaction: vi.fn(),
  },
}));

vi.mock('@/lib/db', () => ({ db: dbMock }));
vi.mock('@/lib/background-jobs/clock', () => ({
  databaseClockNow: databaseClockNowMock,
  databaseNow: databaseNowMock,
}));

import {
  aggregatePieceworkSettlementReports,
  getPieceworkSettlementDay,
  getPieceworkSettlementDetail,
  listWorkerPieceworkSettlements,
  lockPieceworkSettlement,
  lockPieceworkSettlementsForDate,
  markPieceworkSettlementPaid,
  PieceworkSettlementError,
} from '../piecework-settlement';

const NOW = new Date('2026-08-28T08:00:00.000Z');
const ACTOR = {
  id: 'admin-1',
  role: Role.ADMIN,
  username: 'owner',
  displayName: '管理员',
};

function report(
  id: string,
  amount: string,
  operationType: 'PARTIAL' | 'FULL' | 'PACKING',
  orderId = `order-${id}`,
) {
  return {
    id,
    amount: new Decimal(amount),
    reportedCompletedQty: new Decimal(amount.startsWith('-') ? -100 : 100),
    priceBook: { rules: [] },
    entryType: amount.startsWith('-') ? 'REVERSAL' : 'REPORT',
    reversedBy: id === 'original' ? { id: 'reversal' } : null,
    reportedAt: new Date('2026-08-27T04:00:00.000Z'),
    operation: { id: `operation-${id}`, orderId, operationType },
  };
}

function settlementRow(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    id: 'settlement-1',
    reporterId: 'worker-1',
    workDate: new Date('2026-08-27T00:00:00.000Z'),
    status: PieceworkSettlementStatus.LOCKED,
    reportAmount: new Decimal('8.25'),
    adjustmentAmount: new Decimal('0.00'),
    payableAmount: new Decimal('8.25'),
    reporter: { displayName: '张师傅' },
    _count: { items: 3 },
    ...overrides,
  };
}

function attendanceRows(work: unknown[], leave: unknown[] = []) {
  dbMock.attendance.findMany.mockReset().mockImplementation(async ({ where }: { where?: { leaveUnits?: unknown } }) => (where?.leaveUnits ? leave : work));
}

beforeEach(() => {
  attendanceRows([]);
  for (const delegate of [
    dbMock.pieceworkSettlement,
    dbMock.productionReport,
    dbMock.user,
    dbMock.businessAuditLog,
  ]) {
    for (const method of Object.values(delegate)) method.mockReset();
  }
  dbMock.productionWage.findMany.mockReset().mockResolvedValue([]);
  dbMock.productionWage.updateMany.mockReset().mockResolvedValue({ count: 0 });
  dbMock.$executeRaw.mockReset().mockResolvedValue(0);
  dbMock.$transaction
    .mockReset()
    .mockImplementation(async (run: (tx: typeof dbMock) => unknown) =>
      run(dbMock),
    );
  databaseNowMock.mockReset().mockResolvedValue(NOW);
  databaseClockNowMock.mockReset().mockResolvedValue(NOW);
  dbMock.pieceworkSettlement.findUnique.mockResolvedValue(null);
  dbMock.user.findUnique.mockResolvedValue({
    id: 'worker-1',
    displayName: '张师傅',
  });
  dbMock.productionJob.count.mockResolvedValue(0);
  dbMock.productionJob.findMany.mockReset().mockResolvedValue([]);
  dbMock.productionFactReview.count.mockReset().mockResolvedValue(0);
  dbMock.productionWageSupplement.findMany.mockReset().mockResolvedValue([]);
  dbMock.productionReport.findMany.mockResolvedValue([
    report('partial', '3.00', 'PARTIAL', 'order-1'),
    report('full', '5.00', 'FULL', 'order-2'),
    report('packing', '0.25', 'PACKING', 'order-2'),
  ]);
  dbMock.pieceworkSettlement.create.mockResolvedValue(settlementRow());
  dbMock.businessAuditLog.create.mockResolvedValue({ id: 'audit-1' });
});

describe('aggregatePieceworkSettlementReports', () => {
  it('sums immutable operation reports, including PACKING, without a daily-base floor', () => {
    const result = aggregatePieceworkSettlementReports([
      report('partial', '3.00', 'PARTIAL', 'order-1'),
      report('full', '5.00', 'FULL', 'order-2'),
      report('packing', '0.25', 'PACKING', 'order-2'),
    ]);
    expect(result.reportAmount.toFixed(2)).toBe('8.25');
    expect(result.reportCount).toBe(3);
    expect(result.orderCount).toBe(2);
    expect(result.operationCounts).toEqual({
      PARTIAL: 1,
      FULL: 1,
      PACKING: 1,
    });
  });

  it('nets an exact reversal from the append-only ledger', () => {
    const result = aggregatePieceworkSettlementReports([
      report('original', '5.00', 'FULL'),
      report('reversal', '-5.00', 'FULL'),
      report('packing', '0.50', 'PACKING'),
    ]);
    expect(result.reportAmount.toFixed(2)).toBe('0.50');
  });

  it('rejects duplicate report ids instead of paying the same scan twice', () => {
    expect(() =>
      aggregatePieceworkSettlementReports([
        report('same', '1.00', 'FULL'),
        report('same', '1.00', 'FULL'),
      ]),
    ).toThrow(PieceworkSettlementError);
  });
});

describe('lockPieceworkSettlementsForDate', () => {
  it('holds the closed-day discovery gate while scanning reporters', async () => {
    dbMock.productionReport.findMany.mockResolvedValue([]);

    await expect(
      lockPieceworkSettlementsForDate({
        workDate: '2026-08-27',
        actor: ACTOR,
        now: NOW,
      }),
    ).resolves.toEqual({ settled: [], alreadyLocked: [], errors: [] });

    expect(dbMock.$executeRaw.mock.calls[0]?.[1]).toBe(
      'print-shop-erp:piecework-reporting-day:2026-08-27',
    );
    expect(dbMock.$executeRaw.mock.invocationCallOrder[0]).toBeLessThan(
      dbMock.productionReport.findMany.mock.invocationCallOrder[0]!,
    );
  });

  it('uses the database wall clock for the closed-day boundary', async () => {
    await expect(
      lockPieceworkSettlementsForDate({
        workDate: '2026-08-28',
        actor: ACTOR,
      }),
    ).rejects.toMatchObject({ code: 'OPEN_WORK_DATE' });

    expect(databaseClockNowMock).toHaveBeenCalledWith(dbMock);
    expect(dbMock.productionReport.findMany).not.toHaveBeenCalled();
  });
});

describe('piecework settlement read models', () => {
  it('keeps unlocked candidates separate from finance-of-record settlements', async () => {
    dbMock.pieceworkSettlement.findMany.mockResolvedValue([
      {
        ...settlementRow(),
        lockedAt: NOW,
        paidAt: null,
        reporter: { displayName: '张师傅', username: 'zhang' },
      },
    ]);
    dbMock.productionReport.findMany.mockResolvedValue([
      {
        id: 'report-1',
        reporterId: 'worker-2',
        amount: new Decimal('2.50'),
        unit: 'PER_BAG',
        reporter: { displayName: '李师傅', username: 'li' },
        operation: { orderId: 'order-1', operationType: 'PACKING' },
      },
      {
        id: 'report-2',
        reporterId: 'worker-2',
        amount: new Decimal('1.50'),
        unit: 'PER_BOX',
        reporter: { displayName: '李师傅', username: 'li' },
        operation: { orderId: 'order-1', operationType: 'PACKING' },
      },
    ]);

    const result = await getPieceworkSettlementDay({
      workDate: '2026-08-27',
    });

    expect(result.settlements).toHaveLength(1);
    expect(result.candidates).toEqual([
      expect.objectContaining({
        reporterId: 'worker-2',
        reportAmount: '4.00',
        reportCount: 2,
        orderCount: 1,
        operationCounts: { 打包入袋: 1, 打包装盒: 1 },
      }),
    ]);
  });

  it('跨日冲正只影响原报工，预览金额相同也要重新核对变化的生产依据', async () => {
    dbMock.pieceworkSettlement.findMany.mockResolvedValue([]);
    const row = { ...report('new', '120', 'PARTIAL'), reporterId: 'worker-1', reporter: { username: 'zhang', displayName: '张师傅' } };
    const original = { ...row, id: 'other', amount: new Decimal(0) };
    const preview = async () => (await getPieceworkSettlementDay({ workDate: '2026-10-06' })).candidates[0]!;
    dbMock.productionReport.findMany.mockResolvedValue([row, original]);
    const before = await preview();
    dbMock.productionReport.findMany.mockResolvedValue([{ ...original, reversedBy: { id: 'next-day' } }, row]);
    const after = await preview();
    expect(after.payableAmount).toBe('120.00');
    expect(after.payableAmount).toBe(before.payableAmount);
    expect(after.previewBasis).not.toBe(before.previewBasis);
    await expect(lockPieceworkSettlement({ reporterId: row.reporterId, workDate: '2026-10-06', actor: ACTOR,
      now: new Date('2026-10-08T04:00:00Z'), preview: { basis: before.previewBasis, payableAmount: before.payableAmount } }))
      .rejects.toMatchObject({ code: 'PREVIEW_CHANGED' });
    expect(dbMock.pieceworkSettlement.create).not.toHaveBeenCalled();
  });

  it('预览标出全天请假的代登记日不补日薪', async () => {
    dbMock.pieceworkSettlement.findMany.mockResolvedValue([]);
    dbMock.productionReport.findMany.mockResolvedValue([]);
    dbMock.productionWage.findMany.mockResolvedValue([{ id: 'wage-planned', workerId: 'worker-3', amount: new Decimal(20), worker: { displayName: '王师傅', username: 'wang' },
      job: { orderId: 'batch', label: '印刷', workDate: new Date('2026-12-04T00:00:00Z'), completedQty: new Decimal(1000), recordSource: 'ADMIN_BATCH' } }]);
    attendanceRows([], [{ id: 'leave', workerId: 'worker-3', leaveUnits: new Decimal(1), leaveType: null }]);
    const result = await getPieceworkSettlementDay({ workDate: '2026-12-04' });
    expect(result.candidates).toEqual([expect.objectContaining({ reporterId: 'worker-3', reportAmount: '20.00', adjustmentAmount: '0.00', payableAmount: '20.00',
      applies: false, minimumExclusion: 'FULL_DAY_LEAVE_PLANNED_COMPLETION_ONLY' })]);
  });

  it('scopes worker list and detail reads by reporter id', async () => {
    dbMock.pieceworkSettlement.findMany.mockResolvedValue([]);
    dbMock.pieceworkSettlement.findFirst.mockResolvedValue(null);

    await listWorkerPieceworkSettlements({ reporterId: 'worker-1' });
    await getPieceworkSettlementDetail('settlement-1', { id: 'worker-1', role: Role.WORKER });

    expect(dbMock.pieceworkSettlement.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { reporterId: 'worker-1' } }),
    );
    expect(dbMock.pieceworkSettlement.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'settlement-1', reporterId: 'worker-1' },
      }),
    );
  });
});

it('fails closed before querying when the settlement actor is missing or unrelated', async () => {
  // @ts-expect-error runtime callers cannot bypass the required actor either
  await expect(getPieceworkSettlementDetail('settlement-1')).rejects.toThrow('无权');
  await expect(getPieceworkSettlementDetail('settlement-1', { id: 'sales', role: Role.SALES })).rejects.toThrow('无权');
  expect(dbMock.pieceworkSettlement.findFirst).not.toHaveBeenCalled();
});

it('allows an explicit admin actor to read a settlement', async () => {
  await getPieceworkSettlementDetail('settlement-1', { id: 'admin', role: Role.ADMIN });
  expect(dbMock.pieceworkSettlement.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'settlement-1' } }));
});

describe('lockPieceworkSettlement', () => {
  it.each([['0', '100.00'], ['99.99', '100.00'], ['100', '100.00'], ['100.01', '100.01']])('同日提成 %s 只补到日薪', async (amount, expected) => {
    dbMock.productionReport.findMany.mockResolvedValue([report('one', amount, 'PARTIAL')]);
    await lockPieceworkSettlement({ reporterId: 'worker-1', workDate: '2026-10-06', actor: ACTOR, now: new Date('2026-10-07T04:00:00Z') });
    expect(dbMock.pieceworkSettlement.create.mock.calls[0][0].data).toMatchObject({ payableAmount: expected,
      snapshot: { dailyMinimum: { version: 1, amount: '100.00', applies: true, eligibility: 'PRODUCTION' } } });
  });
  it('多单与完工提成合并后只计算一次保底', async () => {
    dbMock.productionReport.findMany.mockResolvedValue([report('one', '60', 'PARTIAL'), report('two', '30', 'FULL')]);
    dbMock.productionWage.findMany.mockResolvedValue([{ id: 'wage', amount: new Decimal(20), jobId: 'job', workDate: new Date('2026-10-06T00:00:00Z'), job: { orderId: 'three', label: '包装' }, entries: [] }]);
    await lockPieceworkSettlement({ reporterId: 'worker-1', workDate: '2026-10-06', actor: ACTOR, now: new Date('2026-10-07T04:00:00Z') });
    expect(dbMock.pieceworkSettlement.create.mock.calls[0][0].data).toMatchObject({ reportAmount: '110.00', adjustmentAmount: '0.00', payableAmount: '110.00' });
  });
  it('仅有半天出勤也结算 100 元并冻结原考勤依据', async () => {
    dbMock.productionReport.findMany.mockResolvedValue([]);
    attendanceRows([{ id: 'att', workerId: 'worker-1', workUnits: new Decimal('0.5'), roleSnapshot: 'WORKER', workerTypeSnapshot: 'MACHINE' }]);
    await lockPieceworkSettlement({ reporterId: 'worker-1', workDate: '2026-10-06', actor: ACTOR, now: new Date('2026-10-07T04:00:00Z') });
    expect(dbMock.pieceworkSettlement.create.mock.calls[0][0].data).toMatchObject({ reportAmount: '0.00', adjustmentAmount: '100.00', payableAmount: '100.00',
      snapshot: { dailyMinimum: { eligibility: 'ATTENDANCE', attendance: [{ id: 'att', workUnits: '0.5', role: 'WORKER', workerType: 'MACHINE' }], fullDayLeave: null, exclusion: null, excludedProductionWageIds: [] } } });
  });
  // 业主 2026-12-04 规则 2：全天请假 + 只有代登记 → 提成照结、不补日薪，排除证据冻结进快照。
  const plannedWage = (recordSource: string) => ({ id: 'wage-planned', amount: new Decimal(20), jobId: 'job', workDate: new Date('2026-12-04T00:00:00Z'), entries: [],
    job: { orderId: 'batch', label: '印刷', workDate: new Date('2026-12-04T00:00:00Z'), completedQty: new Decimal(1000), recordSource } });
  it.each(['ADMIN_BATCH', 'SHIPMENT_AUTO'])('全天请假当天只有 %s 代登记：只结提成不补日薪', async source => {
    dbMock.productionReport.findMany.mockResolvedValue([]);
    dbMock.productionWage.findMany.mockResolvedValue([plannedWage(source)]);
    attendanceRows([], [{ id: 'leave', workerId: 'worker-1', leaveUnits: new Decimal(1), leaveType: '事假' }]);
    await lockPieceworkSettlement({ reporterId: 'worker-1', workDate: '2026-12-04', actor: ACTOR, now: new Date('2026-12-05T04:00:00Z') });
    expect(dbMock.pieceworkSettlement.create.mock.calls[0][0].data).toMatchObject({ reportAmount: '20.00', adjustmentAmount: '0.00', payableAmount: '20.00',
      snapshot: { dailyMinimum: { applies: false, amount: '100.00', exclusion: 'FULL_DAY_LEAVE_PLANNED_COMPLETION_ONLY', excludedProductionWageIds: ['wage-planned'],
        fullDayLeave: { id: 'leave', leaveUnits: '1', leaveType: '事假' }, exclusionRule: { version: 1, effectiveFrom: '2026-12-04' } } } });
  });
  it('全天请假但工单是师傅自己扫码登记：照补日薪', async () => {
    dbMock.productionReport.findMany.mockResolvedValue([]);
    dbMock.productionWage.findMany.mockResolvedValue([plannedWage('WORKER_SCAN')]);
    attendanceRows([], [{ id: 'leave', workerId: 'worker-1', leaveUnits: new Decimal(1), leaveType: null }]);
    await lockPieceworkSettlement({ reporterId: 'worker-1', workDate: '2026-12-04', actor: ACTOR, now: new Date('2026-12-05T04:00:00Z') });
    expect(dbMock.pieceworkSettlement.create.mock.calls[0][0].data).toMatchObject({ payableAmount: '100.00', snapshot: { dailyMinimum: { applies: true, exclusion: null } } });
  });
  it('生效后无出勤无生产不能领取日薪', async () => {
    dbMock.productionReport.findMany.mockResolvedValue([]);
    await expect(lockPieceworkSettlement({ reporterId: 'worker-1', workDate: '2026-10-06', actor: ACTOR, now: new Date('2026-10-07T04:00:00Z') })).rejects.toMatchObject({ code: 'NO_REPORTS' });
  });
  it('只有冲正或撤销的记录不锁定工资日', async () => {
    dbMock.productionReport.findMany.mockResolvedValue([{ ...report('original', '5', 'PARTIAL'), operation: { id: 'same', orderId: 'order', operationType: 'PARTIAL' } },
      { ...report('reversal', '-5', 'PARTIAL'), operation: { id: 'same', orderId: 'order', operationType: 'PARTIAL' } }]);
    dbMock.productionWage.findMany.mockResolvedValue([{ id: 'wage', amount: new Decimal(0), jobId: 'job', job: { orderId: 'other', label: '误登记', workDate: null, completedQty: null }, entries: [] }]);
    await expect(lockPieceworkSettlement({ reporterId: 'worker-1', workDate: '2026-10-06', actor: ACTOR, now: new Date('2026-10-07T04:00:00Z') })).rejects.toMatchObject({ code: 'NO_REPORTS' });
    expect(dbMock.pieceworkSettlement.create).not.toHaveBeenCalled();
  });
  it('locks only ProductionReport rows for one closed Shanghai day', async () => {
    const receipt = await lockPieceworkSettlement({
      reporterId: 'worker-1',
      workDate: '2026-08-27',
      actor: ACTOR,
      now: NOW,
    });

    expect(receipt).toMatchObject({
      id: 'settlement-1',
      reportAmount: '8.25',
      payableAmount: '8.25',
      reportCount: 3,
      idempotentReplay: false,
    });
    expect(dbMock.productionReport.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          reporterId: 'worker-1',
          settlementItem: null,
        }),
      }),
    );
    // The new settlement boundary has no ProductionTask delegate at all.
    expect('productionTask' in dbMock).toBe(false);
    expect(dbMock.pieceworkSettlement.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          status: PieceworkSettlementStatus.LOCKED,
          reportAmount: '8.25',
          adjustmentAmount: '0.00',
          payableAmount: '8.25',
          items: { create: expect.any(Array) },
        }),
      }),
    );
    const createCall = dbMock.pieceworkSettlement.create.mock.calls[0]?.[0];
    expect(createCall.data.items.create).toHaveLength(3);
    expect(createCall.data.snapshot).toMatchObject({
      ledger: 'PRODUCTION_REPORT_AND_COMPLETION',
      legacyProductionTaskIncluded: false,
      operationCounts: { PARTIAL: 1, FULL: 1, PACKING: 1 },
    });
  });

  it('rejects current-day locking so later scans cannot be omitted', async () => {
    await expect(
      lockPieceworkSettlement({
        reporterId: 'worker-1',
        workDate: '2026-08-28',
        actor: ACTOR,
        now: NOW,
      }),
    ).rejects.toMatchObject({ code: 'OPEN_WORK_DATE' });
    expect(dbMock.productionReport.findMany).not.toHaveBeenCalled();
  });

  it('uses the database wall clock when a caller does not inject time', async () => {
    await expect(
      lockPieceworkSettlement({
        reporterId: 'worker-1',
        workDate: '2026-08-28',
        actor: ACTOR,
      }),
    ).rejects.toMatchObject({ code: 'OPEN_WORK_DATE' });

    expect(databaseClockNowMock).toHaveBeenCalledWith(dbMock);
    expect(dbMock.productionReport.findMany).not.toHaveBeenCalled();
  });

  it('returns an existing locked settlement without rebuilding items', async () => {
    dbMock.pieceworkSettlement.findUnique.mockResolvedValue(settlementRow());
    const receipt = await lockPieceworkSettlement({
      reporterId: 'worker-1',
      workDate: '2026-08-27',
      actor: ACTOR,
      now: NOW,
    });
    expect(receipt.idempotentReplay).toBe(true);
    expect(dbMock.productionReport.findMany).not.toHaveBeenCalled();
    expect(dbMock.pieceworkSettlement.create).not.toHaveBeenCalled();
  });

  it('fails closed when the closed day has no unsettled reports', async () => {
    dbMock.productionReport.findMany.mockResolvedValue([]);
    await expect(
      lockPieceworkSettlement({
        reporterId: 'worker-1',
        workDate: '2026-08-27',
        actor: ACTOR,
        now: NOW,
      }),
    ).rejects.toMatchObject({ code: 'NO_REPORTS' });
    expect(dbMock.pieceworkSettlement.create).not.toHaveBeenCalled();
  });
});

describe('markPieceworkSettlementPaid', () => {
  it('moves LOCKED to PAID under the same reporter/day lock', async () => {
    dbMock.pieceworkSettlement.findUnique
      .mockResolvedValueOnce({
        reporterId: 'worker-1',
        workDate: new Date('2026-08-27T00:00:00.000Z'),
      })
      .mockResolvedValueOnce(settlementRow());
    dbMock.pieceworkSettlement.update.mockResolvedValue(
      settlementRow({ status: PieceworkSettlementStatus.PAID }),
    );

    const receipt = await markPieceworkSettlementPaid({
      settlementId: 'settlement-1',
      actor: ACTOR,
    });
    expect(receipt.status).toBe(PieceworkSettlementStatus.PAID);
    expect(dbMock.pieceworkSettlement.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: {
          status: PieceworkSettlementStatus.PAID,
          paidAt: NOW,
        },
      }),
    );
  });
});

it('待人工核定的多人提成不能进入结算', async () => {
  const row = report('partial', '24.00', 'PARTIAL');
  dbMock.productionReport.findMany.mockResolvedValue([{ ...row, operation: { ...row.operation, payrollReviewRequired: true } }]);
  await expect(lockPieceworkSettlement({ reporterId: 'worker-1', workDate: '2026-08-27', actor: ACTOR })).rejects.toThrow('待人工核定');
  expect(dbMock.pieceworkSettlement.create).not.toHaveBeenCalled();
});

it.each([['PENDING', 'PARTIAL', 'PER_PASS'], ['IN_PROGRESS', 'PARTIAL', 'PER_PASS'], ['IN_PROGRESS', 'FULL', 'PER_PIECE']] as const)('分档烫金工序 %s %s 时禁止提前锁定固定费', async (status, operationType, unit) => {
  const row = report('foil', '24.00', operationType);
  dbMock.productionReport.findMany.mockResolvedValue([{ ...row, unit, priceBook: { rules: [{ operationType, unit, smallOrderAmount: '12' }] }, operation: { ...row.operation, status, payrollReviewRequired: false } }]);
  await expect(lockPieceworkSettlement({ reporterId: 'worker-1', workDate: '2026-08-27', actor: ACTOR })).rejects.toThrow('尚未结束');
  expect(dbMock.pieceworkSettlement.create).not.toHaveBeenCalled();
});

it.each(['COMPLETED', 'CANCELLED'])('已结束且已核定的分档工序 %s 可结算', async (status) => {
  const row = report('partial', '24.00', 'PARTIAL');
  dbMock.productionReport.findMany.mockResolvedValue([{ ...row, unit: 'PER_PASS', priceBook: { rules: [{ operationType: 'PARTIAL', unit: 'PER_PASS', smallOrderAmount: '12' }] }, operation: { ...row.operation, status, payrollReviewRequired: false } }]);
  await lockPieceworkSettlement({ reporterId: 'worker-1', workDate: '2026-08-27', actor: ACTOR });
  expect(dbMock.pieceworkSettlement.create).toHaveBeenCalled();
});

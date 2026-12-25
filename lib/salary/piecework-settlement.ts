import Decimal from 'decimal.js';
import type { Prisma } from '../../generated/prisma/client';
import {
  PieceworkSettlementStatus,
  Role,
} from '../../generated/prisma/enums';
import { writeAuditLogInTx, type AuditActor, type ScheduledAuditActor } from '../audit-log';
import { databaseClockNow, databaseNow } from '../background-jobs/clock';
import { backgroundJobErrorCode } from '../background-jobs/policy';
import { formatYmd } from '../format/dates';
import { parseStrictYmd } from '../auth/schemas';
import { todayShanghai } from '../dashboard/shanghai-clock';
import { db } from '../db';
import { assertExecutionFence, type ExecutionFence } from '../execution-fence';
import { shanghaiDayRange } from './daily-common';
import { frozenWageFacts, settledWageFacts } from './settled-wage-facts';
import { settlementPreviewBasis, type SettlementPreview } from './settlement-preview';
import { reportUsesTieredFoilWage } from './tiered-foil-report';
import { salaryIdentityLockKey } from './hourly-lock';
import { operationLabel } from '@/lib/production/operation-label';
import { listProductionWageObligations } from '@/lib/production/wage-obligations';
import { DAILY_MINIMUM, dailyMinimumEligibility, dailyMinimumPay, PLANNED_LEAVE_EXCLUSION } from './daily-minimum';
import { dailyMinimumAttendance, dailyMinimumFullDayLeave } from './daily-minimum-attendance';
import { listNonPieceworkProduction, nonPieceworkProductionEvidence } from './daily-minimum-production';
import {
  pieceworkReportingDayGateLockKey,
  pieceworkSettlementLockKey,
} from './piecework-lock';

export { pieceworkSettlementLockKey } from './piecework-lock';

export type PieceworkSettlementReport = {
  id: string;
  amount: Decimal.Value;
  entryType: string;
  operation: {
    id: string;
    orderId: string;
    operationType: string;
  };
};

export type PieceworkSettlementAggregate = {
  reportAmount: Decimal;
  reportCount: number;
  orderCount: number;
  operationCounts: Record<string, number>;
  reportIds: string[];
};

export type PieceworkSettlementReceipt = {
  id: string;
  reporterId: string;
  reporterName: string;
  workDate: string;
  status: PieceworkSettlementStatus;
  reportAmount: string;
  adjustmentAmount: string;
  payableAmount: string;
  reportCount: number;
  idempotentReplay: boolean;
};

export type PieceworkSettlementBatchResult = {
  /** 本次新生成的结算。 */
  settled: PieceworkSettlementReceipt[];
  /** 当日此前已有结算、本次沿用的师傅，包括仍待补发或待核定的。 */
  alreadyLocked: PieceworkSettlementReceipt[];
  errors: Array<{ reporterId: string; reporterName: string; message: string }>;
};

/** 批次中途停止时的进度；可以完整转为 JSON，随失败任务保存。 */
export type PieceworkSettlementBatchProgress = PieceworkSettlementBatchResult & {
  /** 处理时出错的师傅。故障可能发生在提交之后，是否锁定以结算记录为准。 */
  interrupted: { reporterId: string; reporterName: string };
  notAttemptedCount: number;
  errorCodes: string[];
};

/** 逐人锁定中途遇到系统异常：此前师傅的结算已经提交，原异常保留在 cause。 */
export class PieceworkSettlementBatchInterruptedError extends Error {
  constructor(
    public readonly partialResult: PieceworkSettlementBatchProgress,
    cause: unknown,
  ) {
    super('piecework settlement batch interrupted by an unexpected error', { cause });
    this.name = 'PieceworkSettlementBatchInterruptedError';
  }
}

export class PieceworkSettlementError extends Error {
  constructor(
    public readonly code:
      | 'INVALID_ACTOR'
      | 'OPEN_WORK_DATE'
      | 'REPORTER_NOT_FOUND'
      | 'NO_REPORTS'
      | 'PREVIEW_CHANGED'
      | 'SETTLEMENT_STATE_CONFLICT'
      | 'SETTLEMENT_NOT_FOUND',
    message: string,
  ) {
    super(message);
    this.name = 'PieceworkSettlementError';
  }
}

const MAX_SETTLEMENT_AMOUNT = new Decimal('999999999999.99');

function assertAdmin(actor: AuditActor): void {
  if (actor.role !== Role.ADMIN) {
    throw new PieceworkSettlementError(
      'INVALID_ACTOR',
      '只有管理员可以锁定或发放计件结算',
    );
  }
}

/** 锁定日结可由管理员操作，也可由已通过定时接口鉴权的任务执行。发放只接受管理员。 */
function assertSettlementLocker(actor: AuditActor | ScheduledAuditActor): void {
  if (!('scheduledTask' in actor)) assertAdmin(actor);
}

function assertClosedWorkDate(workDate: string, now: Date): void {
  // shanghaiDayRange performs the strict calendar-date validation first.
  shanghaiDayRange(workDate);
  if (workDate >= todayShanghai(now)) {
    throw new PieceworkSettlementError(
      'OPEN_WORK_DATE',
      `不能锁定当前或未来日期的计件结算（${formatYmd(workDate)}，上海时间）`,
    );
  }
}

function settlementDateKey(value: Date): string {
  return value.toISOString().slice(0, 10);
}

/**
 * Read model for the owner list. Candidate reports and frozen settlements are
 * intentionally returned as separate collections: a candidate amount is not
 * finance-of-record until the immutable settlement row exists.
 */
export async function getPieceworkSettlementDay(input: {
  workDate: string;
  reporterId?: string;
  status?: PieceworkSettlementStatus;
}) {
  const dateCol = parseStrictYmd(input.workDate);
  if (!dateCol) {
    throw new PieceworkSettlementError(
      'SETTLEMENT_STATE_CONFLICT',
      `日期格式非法或非法日历日期（应为合法 YYYY-MM-DD）：${input.workDate}`,
    );
  }
  const { start, end } = shanghaiDayRange(input.workDate);
  const [settlements, reports, productionWages, obligations, attendance, leave, production] = await Promise.all([
    db.pieceworkSettlement.findMany({
      where: {
        workDate: dateCol,
        ...(input.reporterId ? { reporterId: input.reporterId } : {}),
        ...(input.status ? { status: input.status } : {}),
      },
      orderBy: [{ reporter: { displayName: 'asc' } }, { id: 'asc' }],
      select: {
        id: true,
        reporterId: true,
        workDate: true,
        status: true,
        reportAmount: true,
        adjustmentAmount: true,
        payableAmount: true,
        lockedAt: true,
        paidAt: true,
        reporter: { select: { displayName: true, username: true } },
        _count: { select: { items: true, productionWages: true } },
      },
    }),
    db.productionReport.findMany({
      where: {
        reportedAt: { gte: start, lt: end },
        settlementItem: null,
        ...(input.reporterId ? { reporterId: input.reporterId } : {}),
      },
      orderBy: [{ reporter: { displayName: 'asc' } }, { reportedAt: 'asc' }],
      select: {
        id: true,
        reporterId: true,
        amount: true,
        unit: true,
        entryType: true,
        reversedBy: { select: { id: true } },
        reportedCompletedQty: true,
        reporter: { select: { displayName: true, username: true } },
        operation: {
          select: { id: true, orderId: true, operationType: true },
        },
      },
    }),
    db.productionWage.findMany({ where: { workDate: dateCol, settlementId: null, ...(input.reporterId ? { workerId: input.reporterId } : {}) },
      include: { worker: { select: { displayName: true, username: true } }, job: { select: { orderId: true, label: true, workDate: true, completedQty: true, recordSource: true } } } }),
    listProductionWageObligations(db, { workDate: dateCol, workerId: input.reporterId }),
    dailyMinimumAttendance(db, input.workDate, input.reporterId),
    dailyMinimumFullDayLeave(db, input.workDate, input.reporterId),
    listNonPieceworkProduction(db, input.workDate, input.reporterId),
  ]);

  const reportsByWorker = Map.groupBy(reports, row => row.reporterId);
  const wagesByWorker = Map.groupBy(productionWages, row => row.workerId);
  const obligationsByWorker = Map.groupBy(obligations, row => row.workerId);
  const attendanceByWorker = Map.groupBy(attendance, row => row.workerId);
  const leaveByWorker = Map.groupBy(leave, row => row.workerId);
  const productionByWorker = Map.groupBy(production, row => row.workerId);

  // Status-filtered settlement rows cannot tell which candidates are already locked for the day.
  const candidateIds = [...new Set([...reportsByWorker.keys(), ...wagesByWorker.keys(), ...obligationsByWorker.keys(),
    ...attendanceByWorker.keys(), ...productionByWorker.keys()])];
  const frozenWorkers = candidateIds.length ? await db.pieceworkSettlement.findMany({ where: { workDate: dateCol, reporterId: { in: candidateIds } }, select: { reporterId: true } }) : [];
  const frozenIds = new Set(frozenWorkers.map(row => row.reporterId));

  const candidates = new Map<
    string,
    {
      reporterId: string;
      reporterName: string;
      username: string;
      reportAmount: Decimal;
      reportCount: number;
      orderIds: Set<string>;
      operationCounts: Record<string, number>;
      pendingPricing: number;
    }
  >();
  for (const report of reports) {
    const current = candidates.get(report.reporterId) ?? {
      reporterId: report.reporterId,
      reporterName: report.reporter.displayName,
      username: report.reporter.username,
      reportAmount: new Decimal(0),
      reportCount: 0,
      orderIds: new Set<string>(),
      operationCounts: {},
      pendingPricing: 0,
    };
    current.reportAmount = current.reportAmount.plus(report.amount);
    current.reportCount += 1;
    current.orderIds.add(report.operation.orderId);
    const label = operationLabel(report.operation.operationType, report.unit);
    current.operationCounts[label] = (current.operationCounts[label] ?? 0) + 1;
    candidates.set(report.reporterId, current);
  }

  for (const wage of productionWages) {
    const current = candidates.get(wage.workerId) ?? { reporterId: wage.workerId, reporterName: wage.worker.displayName, username: wage.worker.username, reportAmount: new Decimal(0), reportCount: 0, orderIds: new Set<string>(), operationCounts: {} as Record<string, number>, pendingPricing: 0 };
    if (wage.amount === null) current.pendingPricing++;
    else current.reportAmount = current.reportAmount.plus(wage.amount);
    current.reportCount++;
    current.orderIds.add(wage.job.orderId);
    current.operationCounts[wage.job.label] = (current.operationCounts[wage.job.label] ?? 0) + 1;
    candidates.set(wage.workerId, current);
  }

  for (const item of obligations) {
    const current = candidates.get(item.workerId) ?? { reporterId: item.workerId, reporterName: item.workerName, username: item.username, reportAmount: new Decimal(0), reportCount: 0,
      orderIds: new Set<string>(), operationCounts: {} as Record<string, number>, pendingPricing: 0 };
    current.orderIds.add(item.orderId);
    candidates.set(item.workerId, current);
  }

  for (const row of production) {
    if (frozenIds.has(row.workerId)) continue;
    const current = candidates.get(row.workerId) ?? { reporterId: row.workerId, reporterName: row.worker.displayName, username: row.worker.username, reportAmount: new Decimal(0), reportCount: 0,
      orderIds: new Set<string>(), operationCounts: {} as Record<string, number>, pendingPricing: 0 };
    current.orderIds.add(row.orderId);
    current.operationCounts[row.label] = (current.operationCounts[row.label] ?? 0) + 1;
    candidates.set(row.workerId, current);
  }

  for (const row of attendance) {
    if (frozenIds.has(row.workerId) || candidates.has(row.workerId)) continue;
    candidates.set(row.workerId, { reporterId: row.workerId, reporterName: row.worker.displayName, username: row.worker.username,
      reportAmount: new Decimal(0), reportCount: 0, orderIds: new Set<string>(), operationCounts: {}, pendingPricing: 0 });
  }

  return {
    workDate: input.workDate,
    settlements: settlements.map((row) => ({
      ...row,
      workDate: settlementDateKey(row.workDate),
    })),
    candidates: [...candidates.values()].flatMap((row) => {
      const obligationsForWorker = obligationsByWorker.get(row.reporterId) ?? [];
      const evidence = {
        attendance: attendanceByWorker.get(row.reporterId) ?? [],
        leave: leaveByWorker.get(row.reporterId) ?? [],
        wages: wagesByWorker.get(row.reporterId) ?? [],
        production: productionByWorker.get(row.reporterId) ?? [],
        reports: reportsByWorker.get(row.reporterId) ?? [],
      };
      const decision = dailyMinimumEligibility({ ...evidence, workDate: input.workDate, hasWorkAttendance: evidence.attendance.length > 0, fullDayLeave: evidence.leave.length > 0 });
      const settled = frozenIds.has(row.reporterId);
      const eligible = !settled && decision.eligible;
      if (input.workDate >= DAILY_MINIMUM.effectiveFrom && !eligible && row.reportAmount.isZero() && !row.pendingPricing && !obligationsForWorker.length) return [];
      const pay = row.reportAmount.isNegative() ? { reportAmount: row.reportAmount.toFixed(2), payableAmount: row.reportAmount.toFixed(2), adjustmentAmount: '0.00', applies: false }
        : dailyMinimumPay(row.reportAmount, input.workDate, eligible);
      return [{
        reporterId: row.reporterId,
        reporterName: row.reporterName,
        username: row.username,
        /** 当日工资已锁定，只剩待补发或待核定的事项，不能再次锁定。 */
        settled,
        ...pay,
        previewBasis: settlementPreviewBasis({ ...evidence, payableAmount: pay.payableAmount }),
        reportCount: row.reportCount,
        orderCount: row.orderIds.size,
        operationCounts: row.operationCounts,
        pendingPricing: row.pendingPricing,
        obligations: obligationsForWorker,
        minimumExclusion: decision.exclusion,
      }];
    }),
  };
}

export async function getPieceworkSettlementDetail(
  settlementId: string,
  actor: { id: string; role: Role },
) {
  if (!actor?.id || (actor.role !== Role.ADMIN && actor.role !== Role.WORKER)) {
    throw new Error('无权查看计件结算');
  }
  const settlement = await db.pieceworkSettlement.findFirst({
    where: {
      id: settlementId,
      ...(actor.role === Role.ADMIN ? {} : { reporterId: actor.id }),
    },
    select: {
      id: true,
      reporterId: true,
      workDate: true,
      status: true,
      reportAmount: true,
      adjustmentAmount: true,
      payableAmount: true,
      snapshot: true,
      lockedAt: true,
      paidAt: true,
      createdAt: true,
      reporter: { select: { displayName: true, username: true } },
      productionWages: {
        where: actor.role === Role.WORKER ? { workerId: actor.id } : {},
        select: {
          id: true, workerId: true, workDate: true, amount: true, snapshot: true,
          job: { select: { orderId: true, workerId: true, workOrderVersion: true, label: true, workDate: true, completedQty: true, completedAt: true, order: { select: { orderNo: true, workOrderVersion: true } } } },
          entries: { orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], select: { id: true, amount: true, createdAt: true } },
        },
      },
      items: {
        orderBy: [{ report: { reportedAt: 'asc' } }, { id: 'asc' }],
        select: {
          id: true,
          amount: true,
          snapshot: true,
          report: {
            select: {
              id: true,
              entryType: true,
              reportedCompletedQty: true,
              defectQty: true,
              reworkQty: true,
              chargeableQty: true,
              unit: true,
              rate: true,
              amount: true,
              priceBookVersion: true,
              ruleSetSha256: true,
              snapshot: true,
              reportedAt: true,
              operation: {
                select: {
                  id: true,
                  operationType: true,
                  order: {
                    select: { id: true, orderNo: true, customName: true },
                  },
                },
              },
            },
          },
        },
      },
    },
  });
  if (!settlement) return null;
  return {
    ...settlement,
    productionWages: settlement.productionWages.map((wage) => ({
      id: wage.id, workerId: wage.workerId, workDate: wage.workDate, amount: wage.amount, entries: wage.entries,
      ...settledWageFacts(settlement.snapshot, wage),
      job: { orderId: wage.job.orderId, workerId: wage.job.workerId, workOrderVersion: wage.job.workOrderVersion, label: wage.job.label, order: wage.job.order },
    })),
  };
}

export async function listWorkerPieceworkSettlements(input: {
  reporterId: string;
  from?: Date;
  to?: Date;
}) {
  return db.pieceworkSettlement.findMany({
    where: {
      reporterId: input.reporterId,
      workDate:
        input.from || input.to
          ? { gte: input.from, lte: input.to }
          : undefined,
    },
    orderBy: [{ workDate: 'desc' }, { id: 'desc' }],
    select: {
      id: true,
      workDate: true,
      status: true,
      reportAmount: true,
      adjustmentAmount: true,
      payableAmount: true,
      lockedAt: true,
      paidAt: true,
      _count: { select: { items: true, productionWages: true } },
    },
  });
}

/**
 * Pure aggregation over immutable report snapshots. Reversal entries already
 * carry the exact negative amount, so summing the ledger is sufficient and
 * deliberately does not consult legacy ProductionTask rows or current rates.
 */
export function aggregatePieceworkSettlementReports(
  reports: readonly PieceworkSettlementReport[],
): PieceworkSettlementAggregate {
  let reportAmount = new Decimal(0);
  const orderIds = new Set<string>();
  const operationCounts: Record<string, number> = {};
  const reportIds: string[] = [];
  const seen = new Set<string>();

  for (const report of reports) {
    if (!report.id || seen.has(report.id)) {
      throw new PieceworkSettlementError(
        'SETTLEMENT_STATE_CONFLICT',
        '计件报工账本包含空或重复的 report id',
      );
    }
    seen.add(report.id);
    let amount: Decimal;
    try {
      amount = new Decimal(report.amount);
    } catch {
      throw new PieceworkSettlementError(
        'SETTLEMENT_STATE_CONFLICT',
        `计件报工 ${report.id} 的金额无效`,
      );
    }
    if (!amount.isFinite() || amount.decimalPlaces() > 2) {
      throw new PieceworkSettlementError(
        'SETTLEMENT_STATE_CONFLICT',
        `计件报工 ${report.id} 的金额无效`,
      );
    }
    reportAmount = reportAmount.plus(amount);
    if (reportAmount.abs().gt(MAX_SETTLEMENT_AMOUNT)) {
      throw new PieceworkSettlementError(
        'SETTLEMENT_STATE_CONFLICT',
        '计件结算金额超出可保存范围',
      );
    }
    orderIds.add(report.operation.orderId);
    operationCounts[report.operation.operationType] =
      (operationCounts[report.operation.operationType] ?? 0) + 1;
    reportIds.push(report.id);
  }

  if (reportAmount.isNegative()) {
    throw new PieceworkSettlementError(
      'SETTLEMENT_STATE_CONFLICT',
      '计件结算净额不能小于 0',
    );
  }

  return {
    reportAmount,
    reportCount: reports.length,
    orderCount: orderIds.size,
    operationCounts,
    reportIds,
  };
}

function toReceipt(
  row: {
    id: string;
    reporterId: string;
    workDate: Date;
    status: PieceworkSettlementStatus;
    reportAmount: Decimal.Value;
    adjustmentAmount: Decimal.Value;
    payableAmount: Decimal.Value;
    reporter: { displayName: string };
    _count: { items: number; productionWages?: number };
  },
  idempotentReplay: boolean,
): PieceworkSettlementReceipt {
  return {
    id: row.id,
    reporterId: row.reporterId,
    reporterName: row.reporter.displayName,
    workDate: row.workDate.toISOString().slice(0, 10),
    status: row.status,
    reportAmount: new Decimal(row.reportAmount).toFixed(2),
    adjustmentAmount: new Decimal(row.adjustmentAmount).toFixed(2),
    payableAmount: new Decimal(row.payableAmount).toFixed(2),
    reportCount: row._count.items + (row._count.productionWages ?? 0),
    idempotentReplay,
  };
}

const SETTLEMENT_RECEIPT_SELECT = {
  id: true,
  reporterId: true,
  workDate: true,
  status: true,
  reportAmount: true,
  adjustmentAmount: true,
  payableAmount: true,
  reporter: { select: { displayName: true } },
  _count: { select: { items: true, productionWages: true } },
} satisfies Prisma.PieceworkSettlementSelect;

/**
 * Freeze one reporter's closed Shanghai day into an immutable settlement.
 * The row is created directly as LOCKED because SettlementItem rows are
 * append-only; there is intentionally no delete/rebuild recomputation path.
 */
export async function lockPieceworkSettlement(input: {
  reporterId: string;
  workDate: string;
  actor: AuditActor | ScheduledAuditActor;
  now?: Date;
  /** 逐人确认时传入管理员核对过的依据，与当前记录不一致则拒绝锁定；批量与定时日结不传。 */
  preview?: SettlementPreview;
}): Promise<PieceworkSettlementReceipt> {
  assertSettlementLocker(input.actor);
  const { start, end } = shanghaiDayRange(input.workDate);
  const dateCol = parseStrictYmd(input.workDate)!;

  return db.$transaction(async (tx) => {
    // Reporting takes the day gate before the reporter/day lock. Settlement
    // must use the same order so the closed-day check and final report set are
    // one serial boundary, without introducing an advisory-lock deadlock.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${salaryIdentityLockKey(input.reporterId)}))`;
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${pieceworkReportingDayGateLockKey(
      input.workDate,
    )}))`;
    const now = input.now ?? (await databaseClockNow(tx));
    assertClosedWorkDate(input.workDate, now);
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${pieceworkSettlementLockKey(
      input.reporterId,
      input.workDate,
    )}))`;

    const existing = await tx.pieceworkSettlement.findUnique({
      where: {
        reporterId_workDate: {
          reporterId: input.reporterId,
          workDate: dateCol,
        },
      },
      select: SETTLEMENT_RECEIPT_SELECT,
    });
    if (existing) {
      if (
        existing.status !== PieceworkSettlementStatus.LOCKED &&
        existing.status !== PieceworkSettlementStatus.PAID
      ) {
        throw new PieceworkSettlementError(
          'SETTLEMENT_STATE_CONFLICT',
          '已有未锁定的计件结算，禁止覆盖或重建明细',
        );
      }
      const receipt = toReceipt(existing, true);
      if (input.preview && input.preview.payableAmount !== receipt.payableAmount) {
        throw new PieceworkSettlementError('SETTLEMENT_STATE_CONFLICT',
          `当日工资已由其他操作锁定，应发 ${receipt.payableAmount} 元，与确认时的 ${input.preview.payableAmount} 元不同。请刷新页面后核对明细`);
      }
      return receipt;
    }

    const reporter = await tx.user.findUnique({
      where: { id: input.reporterId },
      select: { id: true, displayName: true },
    });
    if (!reporter) {
      throw new PieceworkSettlementError(
        'REPORTER_NOT_FOUND',
        '报工人不存在',
      );
    }

    const reports = await tx.productionReport.findMany({
      where: {
        reporterId: input.reporterId,
        reportedAt: { gte: start, lt: end },
        settlementItem: null,
      },
      orderBy: [{ reportedAt: 'asc' }, { id: 'asc' }],
      select: {
        id: true,
        amount: true,
        entryType: true,
        reversedBy: { select: { id: true } },
        reportedCompletedQty: true,
        reportedAt: true,
        unit: true,
        priceBook: { select: { rules: { select: { operationType: true, unit: true, smallOrderAmount: true } } } },
        operation: {
          select: { id: true, orderId: true, operationType: true, status: true, payrollReviewRequired: true },
        },
      },
    });
    if (await tx.productionJob.count({ where: { workerId: input.reporterId, workDate: dateCol, status: 'REQUESTED' } })) throw new PieceworkSettlementError('SETTLEMENT_STATE_CONFLICT', '存在生产数量待审批，请先处理对应工单');
    if (await tx.productionFactReview.count({ where: { job: { workerId: input.reporterId }, status: { in: ['OPEN', 'CONFLICT'] }, periodStart: { lte: dateCol }, periodEnd: { gte: dateCol } } })) throw new PieceworkSettlementError('SETTLEMENT_STATE_CONFLICT', '存在待核对历史生产，请从工资待办打开对应工单');
    const productionWages = await tx.productionWage.findMany({ where: { workerId: input.reporterId, workDate: dateCol, settlementId: null }, include: { job: { select: { orderId: true, label: true, workDate: true, completedQty: true, completedAt: true, recordSource: true } }, entries: { select: { id: true } } } });
    if (productionWages.some(wage => wage.amount === null)) throw new PieceworkSettlementError('SETTLEMENT_STATE_CONFLICT', '存在待补录提成，请先在工单详情补录');
    const attendance = await dailyMinimumAttendance(tx, input.workDate, input.reporterId);
    const leave = await dailyMinimumFullDayLeave(tx, input.workDate, input.reporterId);
    const production = await listNonPieceworkProduction(tx, input.workDate, input.reporterId);
    if (reports.length === 0 && productionWages.length === 0 && attendance.length === 0 && production.length === 0) {
      throw new PieceworkSettlementError(
        'NO_REPORTS',
        '该师傅在所选日期没有待结算提成或符合日薪条件的出勤',
      );
    }
    if (reports.some((report) => report.operation.payrollReviewRequired)) throw new PieceworkSettlementError('SETTLEMENT_STATE_CONFLICT', '存在待人工核定的工单提成，请先在工单详情核定');
    // Fixed fees can still need redistribution while another worker may report.
    // Published rules, rather than optional JSON metadata, identify tiered wages.
    const unfinished = reports.some((report) =>
      report.operation.status !== 'COMPLETED' && report.operation.status !== 'CANCELLED' &&
      reportUsesTieredFoilWage(report.operation.operationType, report),
    );
    if (unfinished) throw new PieceworkSettlementError('SETTLEMENT_STATE_CONFLICT', '分档烫金工序尚未结束，请待工序完成或取消并核定提成后结算');
    const aggregate = aggregatePieceworkSettlementReports([...reports, ...productionWages.map(wage => ({ id: wage.id, amount: wage.amount!, entryType: 'PRODUCTION_WAGE', operation: { id: wage.jobId, orderId: wage.job.orderId, operationType: wage.job.label } }))]);
    const decision = dailyMinimumEligibility({ workDate: input.workDate, hasWorkAttendance: attendance.length > 0, fullDayLeave: leave.length > 0, reports, wages: productionWages, production });
    const eligible = decision.eligible;
    if (input.workDate >= DAILY_MINIMUM.effectiveFrom && !eligible && aggregate.reportAmount.isZero()) {
      throw new PieceworkSettlementError('NO_REPORTS', '该师傅在所选日期没有有效生产或符合日薪条件的出勤');
    }
    const pay = dailyMinimumPay(aggregate.reportAmount, input.workDate, eligible);
    if (input.preview && input.preview.basis !== settlementPreviewBasis({ reports, wages: productionWages, attendance, leave, production, payableAmount: pay.payableAmount })) {
      throw new PieceworkSettlementError('PREVIEW_CHANGED', '当日报工、提成或考勤在确认前有变化，尚未锁定。请核对页面上的最新金额后重新锁定');
    }
    const lockedAt = await databaseNow(tx);
    const snapshot = {
      schemaVersion: 2,
      ledger: 'PRODUCTION_REPORT_AND_COMPLETION',
      productionWages: productionWages.map(wage => ({ id: wage.id, amount: wage.amount!.toString(), entryIds: wage.entries.map(entry => entry.id), ...frozenWageFacts(wage) })),
      legacyProductionTaskIncluded: false,
      reporterId: reporter.id,
      workDate: input.workDate,
      range: { start: start.toISOString(), end: end.toISOString() },
      reportIds: aggregate.reportIds,
      reportCount: aggregate.reportCount,
      orderCount: aggregate.orderCount,
      operationCounts: aggregate.operationCounts,
      reportAmount: aggregate.reportAmount.toFixed(2),
      adjustmentAmount: pay.adjustmentAmount,
      payableAmount: pay.payableAmount,
      dailyMinimum: { ...DAILY_MINIMUM, applies: pay.applies, eligibility: attendance.length ? 'ATTENDANCE' : 'PRODUCTION',
        attendance: attendance.map(row => ({ id: row.id, workUnits: row.workUnits.toString(), role: row.roleSnapshot, workerType: row.workerTypeSnapshot })),
        // 无提成行的非计件生产同样是保底依据，冻结任务、数量与登记来源。
        production: nonPieceworkProductionEvidence(production),
        // 业主 2026-12-04 规则 2：全天请假且只有代登记时冻结排除证据。
        fullDayLeave: leave[0] ? { id: leave[0].id, leaveUnits: leave[0].leaveUnits.toString(), leaveType: leave[0].leaveType } : null,
        exclusion: decision.exclusion, excludedProductionWageIds: decision.excludedWageIds, excludedProductionJobIds: decision.excludedJobIds,
        ...(decision.exclusion ? { exclusionRule: PLANNED_LEAVE_EXCLUSION } : {}) },
      lockedAt: lockedAt.toISOString(),
    } satisfies Prisma.InputJsonObject;

    const created = await tx.pieceworkSettlement.create({
      data: {
        reporterId: reporter.id,
        workDate: dateCol,
        status: PieceworkSettlementStatus.LOCKED,
        reportAmount: aggregate.reportAmount.toFixed(2),
        adjustmentAmount: pay.adjustmentAmount,
        payableAmount: pay.payableAmount,
        snapshot,
        lockedAt,
        items: {
          create: reports.map((report) => ({
            reportId: report.id,
            amount: report.amount,
            snapshot: {
              schemaVersion: 1,
              reportId: report.id,
              entryType: report.entryType,
              reportedAt: report.reportedAt.toISOString(),
              operationId: report.operation.id,
              orderId: report.operation.orderId,
              operationType: report.operation.operationType,
              amount: new Decimal(report.amount).toFixed(2),
            } satisfies Prisma.InputJsonObject,
          })),
        },
      },
      select: SETTLEMENT_RECEIPT_SELECT,
    });
    await tx.productionWage.updateMany({ where: { id: { in: productionWages.map(wage => wage.id) } }, data: { settlementId: created.id } });
    created._count.productionWages = productionWages.length;
    await writeAuditLogInTx(tx, {
      actor: input.actor,
      action: 'LOCK',
      entityType: 'PieceworkSettlement',
      entityId: created.id,
      after: snapshot,
      requestMetadata: { source: 'piecework-settlement' },
    });
    return toReceipt(created, false);
  });
}

/**
 * Locks every reporter that still has an unsettled report on one closed day.
 * Each reporter keeps its own transaction and advisory lock, so one malformed
 * ledger cannot roll back settlements already frozen for other reporters.
 */
export async function lockPieceworkSettlementsForDate(input: {
  workDate: string;
  actor: AuditActor | ScheduledAuditActor;
  now?: Date;
  /** 定时任务的执行权；失效后不再锁定后续师傅，已锁定的保留。 */
  fence?: ExecutionFence;
}): Promise<PieceworkSettlementBatchResult> {
  assertSettlementLocker(input.actor);
  const { start, end } = shanghaiDayRange(input.workDate);
  const discovery = await db.$transaction(async (tx) => {
    // The discovery scan itself is the close boundary. A live report for this
    // day either committed before this gate (and is visible below), or will
    // re-read clock_timestamp() after the gate and move to the current day.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${pieceworkReportingDayGateLockKey(
      input.workDate,
    )}))`;
    const now = input.now ?? (await databaseClockNow(tx));
    assertClosedWorkDate(input.workDate, now);
    const reporters = await tx.productionReport.findMany({
      where: {
        reportedAt: { gte: start, lt: end },
        settlementItem: null,
      },
      distinct: ['reporterId'],
      orderBy: { reporterId: 'asc' },
      select: {
        reporterId: true,
        reporter: { select: { displayName: true } },
      },
    });
    const workDate = parseStrictYmd(input.workDate)!;
    const manualReporters = await tx.productionWage.findMany({ where: { workDate, settlementId: null }, distinct: ['workerId'], select: { workerId: true, worker: { select: { displayName: true } } } });
    const seen = new Set(reporters.map(row => row.reporterId));
    function addReporter(reporterId: string, reporter: { displayName: string }) {
      if (seen.has(reporterId)) return;
      seen.add(reporterId);
      reporters.push({ reporterId, reporter });
    }
    for (const wage of manualReporters) addReporter(wage.workerId, wage.worker);
    for (const item of await listProductionWageObligations(tx, { workDate })) addReporter(item.workerId, { displayName: item.workerName });
    const minimumRows = [...await dailyMinimumAttendance(tx, input.workDate), ...await listNonPieceworkProduction(tx, input.workDate)];
    const minimumIds = [...new Set(minimumRows.map(row => row.workerId))].filter(id => !seen.has(id));
    if (minimumIds.length) {
      const frozen = await tx.pieceworkSettlement.findMany({ where: { workDate, reporterId: { in: minimumIds } }, select: { reporterId: true } });
      for (const row of frozen) seen.add(row.reporterId);
      for (const row of minimumRows) addReporter(row.workerId, row.worker);
    }
    return { now, reporters };
  });
  const settled: PieceworkSettlementReceipt[] = [];
  const alreadyLocked: PieceworkSettlementReceipt[] = [];
  const errors: PieceworkSettlementBatchResult['errors'] = [];
  for (const [index, reporter] of discovery.reporters.entries()) {
    await assertExecutionFence(input.fence);
    try {
      const receipt = await lockPieceworkSettlement({
        reporterId: reporter.reporterId,
        workDate: input.workDate,
        actor: input.actor,
        now: discovery.now,
      });
      (receipt.idempotentReplay ? alreadyLocked : settled).push(receipt);
    } catch (error) {
      // Another concurrent locker may consume the final candidate report
      // between the distinct scan and the per-reporter lock. That is a clean
      // idempotent outcome, not a failed payroll.
      if (
        error instanceof PieceworkSettlementError &&
        error.code === 'NO_REPORTS'
      ) {
        continue;
      }
      if (error instanceof PieceworkSettlementError) {
        errors.push({
          reporterId: reporter.reporterId,
          reporterName: reporter.reporter.displayName,
          message: error.message,
        });
        continue;
      }
      throw new PieceworkSettlementBatchInterruptedError({
        settled,
        alreadyLocked,
        errors,
        interrupted: {
          reporterId: reporter.reporterId,
          reporterName: reporter.reporter.displayName,
        },
        notAttemptedCount: discovery.reporters.length - index - 1,
        errorCodes: [backgroundJobErrorCode(error)],
      }, error);
    }
  }
  return { settled, alreadyLocked, errors };
}

/** Mark a locked settlement paid. PAID rows are database-protected forever. */
export async function markPieceworkSettlementPaid(input: {
  settlementId: string;
  actor: AuditActor;
}): Promise<PieceworkSettlementReceipt> {
  assertAdmin(input.actor);
  return db.$transaction(async (tx) => {
    const locator = await tx.pieceworkSettlement.findUnique({
      where: { id: input.settlementId },
      select: { reporterId: true, workDate: true },
    });
    if (!locator) {
      throw new PieceworkSettlementError(
        'SETTLEMENT_NOT_FOUND',
        '计件结算不存在',
      );
    }
    const workDate = locator.workDate.toISOString().slice(0, 10);
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${pieceworkSettlementLockKey(
      locator.reporterId,
      workDate,
    )}))`;
    const current = await tx.pieceworkSettlement.findUnique({
      where: { id: input.settlementId },
      select: SETTLEMENT_RECEIPT_SELECT,
    });
    if (!current) {
      throw new PieceworkSettlementError(
        'SETTLEMENT_NOT_FOUND',
        '计件结算不存在',
      );
    }
    if (current.status === PieceworkSettlementStatus.PAID) {
      return toReceipt(current, true);
    }
    if (current.status !== PieceworkSettlementStatus.LOCKED) {
      throw new PieceworkSettlementError(
        'SETTLEMENT_STATE_CONFLICT',
        '只有已锁定的计件结算可以标记为已发放',
      );
    }
    const paidAt = await databaseNow(tx);
    const updated = await tx.pieceworkSettlement.update({
      where: { id: current.id },
      data: { status: PieceworkSettlementStatus.PAID, paidAt },
      select: SETTLEMENT_RECEIPT_SELECT,
    });
    await writeAuditLogInTx(tx, {
      actor: input.actor,
      action: 'MARK_PAID',
      entityType: 'PieceworkSettlement',
      entityId: updated.id,
      before: { status: current.status, paidAt: null },
      after: { status: updated.status, paidAt: paidAt.toISOString() },
      requestMetadata: { source: 'piecework-settlement' },
    });
    return toReceipt(updated, false);
  });
}

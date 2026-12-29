import { MetaList, PageHeader } from '@/components/ui-business';
import { WorkerPayslip } from '@/components/business/production/WorkerPayslip';
import { settlementAdjustmentLabel, settlementMinimumNote } from '@/lib/salary/daily-minimum';
import { SettledProductionWages } from '@/components/business/salary/ProductionWageRecords';
import { formatRate } from '@/lib/format/unit-price';
import { operationLabel } from '@/lib/production/operation-label';
import { reportWageLines } from '@/lib/salary/report-display';
import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { cache } from 'react';
import {
  Role,
  SalaryAdjustmentType,
  ProductionReportEntryType,
  PieceworkSettlementStatus,
  WorkerType,
} from '@/generated/prisma/enums';
import { requirePermission } from '@/lib/auth/permissions';
import { getSession } from '@/lib/auth/session';
import {
  getWorkerHourlyPayrollDetail,
  getWorkerPieceworkSettlementDetail,
  getWorkerSalaryDetail,
} from '@/lib/worker-portal';
import {
  MACHINE_TYPE_LABELS,
  WORKER_TYPE_LABELS,
} from '@/lib/auth/role-labels';
import { formatDateShanghai, formatDateTimeShanghai, formatYmd } from '@/lib/format/dates';
import { PaymentStatusBadge } from '@/components/business/salary/SalaryStatusBadge';
import { SalaryFloorBadge } from '@/components/business/salary/SalaryFloorBadge';
import Decimal from 'decimal.js';
import { getAttendanceSummaries } from '@/lib/attendance';

import { formatMoney } from '@/lib/dashboard/format';

type PageProps = { params: Promise<{ id: string }> };

const getWorkerPieceworkSalaryPageData = cache(
  (id: string, actorId: string, actorRole: Role, workerType: WorkerType) =>
    getWorkerSalaryDetail(id, {
      id: actorId,
      role: actorRole,
      workerType,
    }),
);

const getWorkerHourlySalaryPageData = cache(
  (id: string, actorId: string, actorRole: Role, workerType: WorkerType) =>
    getWorkerHourlyPayrollDetail(id, {
      id: actorId,
      role: actorRole,
      workerType,
    }),
);

const getWorkerOperationSettlementPageData = cache(
  (id: string, actorId: string, actorRole: Role, workerType: WorkerType) =>
    getWorkerPieceworkSettlementDetail(id, {
      id: actorId,
      role: actorRole,
      workerType,
    }),
);

const getWorkerArchive = cache(async (id: string, workerId: string, role: Role, workerType: WorkerType) => {
  const daily = await getWorkerPieceworkSalaryPageData(id, workerId, role, workerType);
  if (daily) return { kind: 'daily' as const, record: daily };
  const hourly = await getWorkerHourlySalaryPageData(id, workerId, role, workerType);
  return hourly ? { kind: 'hourly' as const, record: hourly } : null;
});

const ADJUSTMENT_LABELS: Record<SalaryAdjustmentType, string> = {
  BONUS: '奖金',
  DEDUCTION: '扣款',
  CORRECTION: '差错修正',
};

export async function generateMetadata({ params }: PageProps): Promise<Metadata> {
  const session = await getSession();
  const user = session?.user;
  if (!user || user.role !== Role.WORKER || !user.workerType) {
    return { title: '我的工资' };
  }

  const { id } = await params;
  if (
    user.workerType === WorkerType.MACHINE ||
    user.workerType === WorkerType.PACKER
  ) {
    const settlement = await getWorkerOperationSettlementPageData(
      id,
      user.id,
      user.role,
      user.workerType,
    );
    if (settlement) {
      return {
        title: `${formatDateShanghai(settlement.workDate)} · 我的工序计件`,
      };
    }
  }
  const archive = await getWorkerArchive(id, user.id, user.role, user.workerType);
  if (!archive) return { title: '工资记录不存在' };
  return { title: `${archive.kind === 'daily' ? formatDateShanghai(archive.record.date) : archive.record.month} · 我的工资` };
}

export default async function WorkerSalaryDetailPage({ params }: PageProps) {
  const user = await requirePermission('salary:view:self');
  if (user.role !== Role.WORKER || !user.workerType) notFound();
  const { id } = await params;

  if (
    user.workerType === WorkerType.MACHINE ||
    user.workerType === WorkerType.PACKER
  ) {
    const settlement = await getWorkerOperationSettlementPageData(
      id,
      user.id,
      user.role,
      user.workerType,
    );
    if (settlement) {
      return <OperationSettlementDetail settlement={settlement} />;
    }
  }

  const archive = await getWorkerArchive(id, user.id, user.role, user.workerType);
  if (!archive) notFound();
  if (archive.kind === 'hourly') return <HourlySalaryDetail payroll={archive.record} />;
  const salary = archive.record;
  const attendanceEnd = new Date(salary.date);
  attendanceEnd.setUTCDate(attendanceEnd.getUTCDate() + 1);
  const attendance =
    (
      await getAttendanceSummaries([user.id], {
        start: salary.date,
        end: attendanceEnd,
      })
    ).get(user.id) ?? { workUnits: '0', leaveUnits: '0' };
  const pieceworkVsBase = new Decimal(
    salary.totalPieceworkAmount as Decimal.Value,
  ).cmp(new Decimal(salary.baseSalary as Decimal.Value));

  return (
    <div className="min-w-0 space-y-5">
      <PageHeader
        size="worker"
        className="worker-wrap-anywhere"
        back={{ href: '/worker/salary?view=history-daily', label: '返回历史日薪档案' }}
        title={`${formatDateShanghai(salary.date)} 工资明细`}
        status={<>
          <PaymentStatusBadge isPaid={salary.isPaid} />
          <SalaryFloorBadge
            piecework={salary.totalPieceworkAmount as Decimal.Value}
            base={salary.baseSalary as Decimal.Value}
          />
        </>}
        subtitle={<MetaList>{MACHINE_TYPE_LABELS[salary.machineType]}{`上班 ${attendance.workUnits} 天`}{`请假 ${attendance.leaveUnits} 天`}</MetaList>}
      />

      <WorkerPayslip
        rows={[
          { label: '计件合计', value: formatMoney(salary.totalPieceworkAmount) },
          { label: '每日保底', value: formatMoney(salary.baseSalary) },
          { label: '人工调整', value: formatMoney(salary.adjustmentAmount) },
        ]}
        totalLabel="实发工资"
        total={salary.actualSalary}
      />
      {pieceworkVsBase < 0 ? (
        <p className="text-sm text-warning-foreground">
          当日计件工资未达到每日底薪，因此本日工资按底薪计算，再叠加人工调整。
        </p>
      ) : null}

      {salary.adjustments.length > 0 ? (
        <section className="rounded-xl border bg-card p-4">
          <h2 className="font-semibold">工资调整</h2>
          <ul className="mt-2 divide-y text-sm">
            {salary.adjustments.map((entry) => (
              <li key={entry.id} className="py-2">
                <div className="flex min-w-0 flex-wrap gap-3 sm:flex-nowrap">
                  <span className="worker-wrap-anywhere min-w-0 flex-1">
                    {ADJUSTMENT_LABELS[entry.type]}：{entry.reason}
                  </span>
                  <span className="ml-auto shrink-0 font-sans tabular-nums">
                    {Number(entry.amount) > 0 ? '+' : ''}
                    {String(entry.amount)}
                  </span>
                </div>
                <p className="text-xs text-muted-foreground">
                  {formatDateTimeShanghai(entry.createdAt)}
                </p>
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      <section className="rounded-xl border bg-card p-4">
        <h2 className="font-semibold">计件任务（{salary.items.length}）</h2>
        <ul className="mt-2 divide-y">
          {salary.items.map((item) => (
            <li key={item.id} className="py-3 text-sm">
              <div className="flex min-w-0 flex-wrap items-start gap-3 sm:flex-nowrap">
                <div className="min-w-0 flex-1">
                  {item.orderDetailVisible ? (
                    <Link
                      href={`/worker/orders/${item.orderId}`}
                      className="worker-wrap-anywhere inline-flex min-h-11 min-w-11 items-center font-sans tabular-nums underline"
                    >
                      {item.orderNo}
                    </Link>
                  ) : (
                    <p className="worker-wrap-anywhere font-sans tabular-nums font-medium">{item.orderNo}</p>
                  )}
                  <p className="worker-wrap-anywhere mt-1">
                    <MetaList>{item.orderItemName}{item.craftName}</MetaList>
                  </p>
                  <p className="worker-wrap-anywhere mt-1 text-xs text-muted-foreground">
                    <MetaList>{`合格 ${item.completedQty}`}{`不良 ${item.defectQty}`}{`返工 ${item.reworkQty}`}{`板 ${item.boardCount}`}{`下 ${item.pressCount}`}</MetaList>
                  </p>
                  <Link
                    href={`/worker/tasks/${item.productionTaskId}`}
                    className="inline-flex min-h-11 items-center text-sm underline"
                  >
                    查看任务 / 提出计件异议
                  </Link>
                </div>
                <div className="ml-auto shrink-0 text-right">
                  <p className="font-sans tabular-nums font-medium">
                    {formatMoney(item.pieceworkAmount)}
                  </p>
                  <p className="text-xs text-muted-foreground">
                    {formatDateTimeShanghai(item.completedAt)}
                  </p>
                </div>
              </div>
            </li>
          ))}
          {salary.items.length === 0 ? (
            <li className="py-6 text-center text-sm text-muted-foreground">
              该日没有任务明细。
            </li>
          ) : null}
        </ul>
      </section>
    </div>
  );
}

type OperationSettlementDetailData = NonNullable<
  Awaited<ReturnType<typeof getWorkerPieceworkSettlementDetail>>
>;

function OperationSettlementDetail({
  settlement,
}: {
  settlement: OperationSettlementDetailData;
}) {
  return (
    <div className="min-w-0 space-y-5">
      <PageHeader
        size="worker"
        className="worker-wrap-anywhere"
        back={{ href: '/worker/salary', label: '返回我的工资' }}
        title={`${formatDateShanghai(settlement.workDate)} 工序计件明细`}
        status={<PaymentStatusBadge isPaid={settlement.status === PieceworkSettlementStatus.PAID} />}
        subtitle={settlement.paidAt ? `发放时间：${formatDateTimeShanghai(settlement.paidAt)}` : undefined}
      />

      <WorkerPayslip
        rows={[
          { label: '报工金额', value: formatMoney(settlement.reportAmount) },
          { label: settlementAdjustmentLabel(settlement.snapshot), value: formatMoney(settlement.adjustmentAmount) },
        ]}
        totalLabel="应发工资"
        total={settlement.payableAmount}
      />
      {settlementMinimumNote(settlement.snapshot) ? <p className="worker-wrap-anywhere text-sm text-muted-foreground">{settlementMinimumNote(settlement.snapshot)}</p> : null}

      <SettledProductionWages wages={settlement.productionWages} />
      {settlement.items.length > 0 ? <section className="rounded-xl border bg-card p-4">
        <h2 className="font-semibold">工序报工（{settlement.items.length}）</h2>
        <ul className="mt-2 divide-y">
          {settlement.items.map(({ report }) => (
            <li key={report.id} className="py-3 text-sm">
              <div className="flex min-w-0 flex-wrap items-start gap-3 sm:flex-nowrap">
                <div className="min-w-0 flex-1">
                  <Link
                    href={`/worker/orders/${report.operation.order.id}`}
                    className="worker-wrap-anywhere inline-flex min-h-11 min-w-11 items-center font-sans tabular-nums underline"
                  >
                    {report.operation.order.orderNo}
                  </Link>
                  <p className="worker-wrap-anywhere mt-1">
                    <MetaList>
                      {operationLabel(report.operation.operationType, report.unit)}
                      {report.entryType === ProductionReportEntryType.ADJUSTMENT ? '人工调整' : report.entryType === ProductionReportEntryType.REVERSAL ? '冲正' : null}
                    </MetaList>
                  </p>
                  <p className="worker-wrap-anywhere mt-1 text-xs text-muted-foreground">
                    <MetaList>{`合格 ${report.reportedCompletedQty}`}{`不良 ${report.defectQty}`}{`返工 ${report.reworkQty}`}</MetaList>
                  </p>
                  {reportWageLines({ ...report, operationType: report.operation.operationType, chargeableQty: String(report.chargeableQty), rate: String(report.rate), amount: String(report.amount) }).map((line, index) => <p key={index} className="mt-1 text-sm">{line}</p>)}
                  <Link href={`/worker/reports/${report.id}`} className="inline-flex min-h-11 items-center text-sm underline">报工明细与问题反馈</Link>
                </div>
                <div className="ml-auto shrink-0 text-right">
                  <p className="font-sans tabular-nums font-medium">
                    {formatMoney(report.amount)}
                  </p>
                  <p className="text-xs text-muted-foreground">
                    {formatDateTimeShanghai(report.reportedAt)}
                  </p>
                </div>
              </div>
            </li>
          ))}
        </ul>
      </section> : null}
    </div>
  );
}

type HourlySalaryDetailData = NonNullable<
  Awaited<ReturnType<typeof getWorkerHourlyPayrollDetail>>
>;

function HourlySalaryDetail({
  payroll,
}: {
  payroll: HourlySalaryDetailData;
}) {
  const workerType = payroll.payrollWorkerType;
  const dailyDetails = parseHourlyDailyDetails(payroll.dailyDetail);

  return (
    <div className="min-w-0 space-y-5">
      <PageHeader
        size="worker"
        className="worker-wrap-anywhere"
        back={{ href: '/worker/salary?view=history-hourly', label: '返回历史打包时薪档案' }}
        title={`${payroll.month} 工资明细`}
        status={<PaymentStatusBadge isPaid={payroll.isPaid} />}
        subtitle={<>
          <span className="block">{workerType ? WORKER_TYPE_LABELS[workerType] : '历史岗位未知'}</span>
          {payroll.isPaid && payroll.paidAt ? <span className="block">发放时间：{formatDateTimeShanghai(payroll.paidAt)}</span> : null}
        </>}
      />

      <WorkerPayslip
        rows={[
          { label: '正常工时', value: `${payroll.totalWorkHours} 小时` },
          { label: '正常时薪', value: `${formatRate(payroll.hourlyRate)} / 小时` },
          { label: '正常工时工资', value: formatMoney(payroll.baseSalary) },
          { label: '加班工时', value: `${payroll.totalOtHours} 小时` },
          { label: '加班倍率', value: `${payroll.otMultiplier} 倍` },
          { label: '加班工资', value: formatMoney(payroll.otSalary) },
        ]}
        totalLabel="实发工资"
        total={payroll.totalSalary}
      />

      <section className="rounded-xl border bg-card p-4">
        <h2 className="font-semibold">每日工时（{dailyDetails.length}）</h2>
        {dailyDetails.length === 0 ? (
          <p className="py-6 text-center text-sm text-muted-foreground">
            该月没有每日工时明细。
          </p>
        ) : (
          <ul className="mt-2 divide-y text-sm">
            {dailyDetails.map((detail) => (
              <li key={detail.date} className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 py-3 tabular-nums">
                <span className="font-medium">{formatYmd(detail.date)}</span>
                <MetaList className="text-muted-foreground">{`正常 ${detail.normalHours} 小时`}{`加班 ${detail.otHours} 小时`}</MetaList>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}

type HourlyDailyDetail = {
  date: string;
  normalHours: string;
  otHours: string;
};

function parseHourlyDailyDetails(value: unknown): HourlyDailyDetail[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return [];
    const row = entry as Record<string, unknown>;
    if (typeof row.date !== 'string') return [];
    return [
      {
        date: row.date,
        normalHours: String(row.normalHours ?? '0'),
        otHours: String(row.otHours ?? '0'),
      },
    ];
  });
}

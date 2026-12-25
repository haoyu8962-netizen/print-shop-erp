import { SettledProductionWages } from '@/components/business/salary/ProductionWageRecords';
import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { cache } from 'react';
import {
  ProductionReportEntryType,
  PieceworkSettlementStatus,
} from '@/generated/prisma/enums';
import { requirePermission } from '@/lib/auth/permissions';
import { hasPermission } from '@/lib/auth/permissions-dict';
import { getSession } from '@/lib/auth/session';
import { formatMoney } from '@/lib/dashboard/format';
import {
  formatDateInputShanghai,
  formatDateShanghai,
  formatDateTimeShanghai,
  formatYmd,
} from '@/lib/format/dates';
import { operationLabel } from '@/lib/production/operation-label';
import { REPORT_UNIT_LABELS } from '@/lib/salary/report-display';
import { getPieceworkSettlementDetail } from '@/lib/salary/piecework-settlement';
import { settlementAdjustmentLabel, settlementMinimumNote } from '@/lib/salary/daily-minimum';
import { MarkPieceworkSettlementPaidForm } from '@/components/business/salary/PieceworkSettlementActions';
import { PieceworkSettlementStatusBadge } from '@/components/business/salary/SalaryStatusBadge';
import { buttonVariants } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { PageHeader, TableEmptyState, TableScrollArea } from '@/components/ui-business';
import { BreadcrumbEntity, BreadcrumbParent } from '@/components/business/admin/breadcrumb-entity';
import { formatRate } from '@/lib/format/unit-price';

type PageProps = { params: Promise<{ id: string }> };

const getPageData = cache(async (id: string) => {
  const actor = await requirePermission('salary:view:all');
  return getPieceworkSettlementDetail(id, actor);
});

export async function generateMetadata({ params }: PageProps): Promise<Metadata> {
  const session = await getSession();
  if (!session || !hasPermission('salary:view:all', session.user.role)) {
    return { title: '工序计件结算' };
  }
  const { id } = await params;
  const settlement = await getPageData(id);
  return {
    title: settlement
      ? `${settlement.reporter.displayName} ${formatDateShanghai(settlement.workDate)} · 工序计件结算`
      : '计件结算不存在',
  };
}

export default async function PieceworkSettlementDetailPage({
  params,
}: PageProps) {
  await requirePermission('salary:view:all');
  const { id } = await params;
  const settlement = await getPageData(id);
  if (!settlement) notFound();
  const workDate = formatDateInputShanghai(settlement.workDate);
  const returnTo = `/owner/salary/piecework/${settlement.id}`;

  return (
    <div className="space-y-6">
      {/* 返回工序计件结算由面包屑父级承担，回到本单所在的结算日期。 */}
      <BreadcrumbParent href={`/owner/salary/piecework?date=${workDate}`} />
      <BreadcrumbEntity label={`${settlement.reporter.displayName} · ${formatYmd(workDate)}`} />
      <PageHeader
        title={`${settlement.reporter.displayName} · ${formatYmd(workDate)}`}
        subtitle="已结算报工明细"
        status={<PieceworkSettlementStatusBadge status={settlement.status} />}
        actions={
          <div className="flex flex-wrap gap-2">
            <a
              href={`/api/salary/piecework-settlements/export?from=${workDate}&to=${workDate}&workerId=${settlement.reporterId}`}
              className={buttonVariants({ variant: 'outline' })}

              download
            >
              导出计件结算
            </a>
          </div>
        }
      />

      <section className="grid gap-3 sm:grid-cols-2 lg:grid-cols-6">
        <Summary label="状态" value={<PieceworkSettlementStatusBadge status={settlement.status} />} />
        <Summary label="报工金额" value={formatMoney(settlement.reportAmount)} />
        <Summary label={settlementAdjustmentLabel(settlement.snapshot)} value={formatMoney(settlement.adjustmentAmount)} />
        <Summary label="应发" value={formatMoney(settlement.payableAmount)} strong />
        <Summary label="明细数" value={`${settlement.items.length + settlement.productionWages.length} 条`} />
        <Summary
          label={settlement.paidAt ? '发放时间' : '锁定时间'}
          value={
            settlement.paidAt
              ? formatDateTimeShanghai(settlement.paidAt)
              : settlement.lockedAt
                ? formatDateTimeShanghai(settlement.lockedAt)
                : '—'
          }
        />
      </section>
      {settlementMinimumNote(settlement.snapshot) ? <p className="text-sm text-muted-foreground">{settlementMinimumNote(settlement.snapshot)}</p> : null}

      <SettledProductionWages wages={settlement.productionWages} admin />
      {settlement.status === PieceworkSettlementStatus.LOCKED ? (
        <section className="rounded-xl border bg-card p-4 shadow-sm">
          <MarkPieceworkSettlementPaidForm
            settlementId={settlement.id}
            reporterName={settlement.reporter.displayName}
            workDate={workDate}
            amount={String(settlement.payableAmount)}
            returnTo={returnTo}
          />
        </section>
      ) : null}

      <section className="space-y-3">
        <h2 className="font-semibold">报工明细</h2>
        <TableScrollArea label="计件结算报工明细" className="rounded-xl border bg-card shadow-sm">
          <table className="w-full min-w-[1080px] text-sm">
            <thead className="border-b bg-muted/40 text-xs text-muted-foreground">
              <tr>
                <th className="px-4 py-2 text-left">工单</th>
                <th className="px-4 py-2 text-left">工序</th>
                <th className="px-4 py-2 text-center">类型</th>
                <th className="px-4 py-2 text-right">合格 / 不良 / 返工</th>
                <th className="px-4 py-2 text-right">计薪数</th>
                <th className="px-4 py-2 text-right">工价</th>
                <th className="px-4 py-2 text-right">金额</th>
                <th className="px-4 py-2 text-left">工价版本</th>
                <th className="px-4 py-2 text-left">报工时间</th>
              </tr>
            </thead>
            <tbody className="divide-y">
              {settlement.items.length === 0 ? (
                <TableEmptyState colSpan={9} title="暂无报工明细" description="本单只含日薪或完工提成。" />
              ) : null}
              {settlement.items.map(({ report }) => (
                <tr key={report.id}>
                  <td className="px-4 py-3">
                    <Link
                      href={`/orders/${report.operation.order.id}`}
                      className="font-sans tabular-nums underline decoration-primary"
                    >
                      {report.operation.order.orderNo}
                    </Link>
                    {report.operation.order.customName ? (
                      <p className="mt-1 text-xs text-muted-foreground">
                        {report.operation.order.customName}
                      </p>
                    ) : null}
                  </td>
                  <td className="px-4 py-3">
                    {operationLabel(report.operation.operationType, report.unit)}
                  </td>
                  <td className="px-4 py-3 text-center">
                    <Badge variant="outline">
                      {report.entryType === ProductionReportEntryType.ADJUSTMENT ? '人工调整' : report.entryType === ProductionReportEntryType.REVERSAL
                        ? '冲正'
                        : '报工'}
                    </Badge>
                  </td>
                  <td className="px-4 py-3 text-right font-sans tabular-nums">
                    {String(report.reportedCompletedQty)} / {String(report.defectQty)} /{' '}
                    {String(report.reworkQty)}
                  </td>
                  <td className="px-4 py-3 text-right font-sans tabular-nums">
                    {String(report.chargeableQty)} {REPORT_UNIT_LABELS[report.unit]}
                  </td>
                  <td className="px-4 py-3 text-right font-sans tabular-nums">
                    {formatRate(report.rate)}
                  </td>
                  <td className="px-4 py-3 text-right font-sans tabular-nums font-medium">
                    {formatMoney(report.amount)}
                  </td>
                  <td className="px-4 py-3 text-xs text-muted-foreground">
                    v{report.priceBookVersion}
                  </td>
                  <td className="px-4 py-3 text-xs text-muted-foreground">
                    {formatDateTimeShanghai(report.reportedAt)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </TableScrollArea>
      </section>
    </div>
  );
}

function Summary({
  label,
  value,
  strong = false,
}: {
  label: string;
  value: React.ReactNode;
  strong?: boolean;
}) {
  return (
    <div className="rounded-xl border bg-card p-4 shadow-sm">
      <p className="text-xs text-muted-foreground">{label}</p>
      <div
        className={`mt-1 font-sans tabular-nums ${strong ? 'text-lg font-semibold' : 'font-medium'}`}
      >
        {value}
      </div>
    </div>
  );
}

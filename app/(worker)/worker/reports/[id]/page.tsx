import Link from 'next/link';
import { MetaList, PageHeader } from '@/components/ui-business';
import { notFound } from 'next/navigation';
import { requirePermission } from '@/lib/auth/permissions';
import { getWorkerReport } from '@/lib/production/worker-report-portal';
import { operationLabel } from '@/lib/production/operation-label';
import { reportWageLines } from '@/lib/salary/report-display';
import { formatMoney } from '@/lib/dashboard/format';
import { formatDateTimeShanghai } from '@/lib/format/dates';
import { ReportDisputeForm } from '@/components/business/production/ReportDisputeForms';
import { TaskDisputeStatusBadge } from '@/components/business/production/TaskDisputeStatusBadge';

export const metadata = { title: '我的报工明细' };
export default async function WorkerReportPage({ params }: { params: Promise<{ id: string }> }) {
  const actor = await requirePermission('salary:view:self');
  const report = await getWorkerReport((await params).id, actor);
  if (!report) notFound();
  const lines = reportWageLines({ ...report, operationType: report.operation.operationType, amount: report.amount.toString(), chargeableQty: report.chargeableQty.toString(), rate: report.rate.toString() });
  return (
    <div className="space-y-6">
      <PageHeader
        size="worker"
        back={{ href: '/worker/reports', label: '返回我的报工' }}
        title="我的报工明细"
        subtitle={<>
          <span className="block"><MetaList>{report.operation.order.orderNo}{operationLabel(report.operation.operationType, report.unit)}</MetaList></span>
          <span className="block">{formatDateTimeShanghai(report.reportedAt)}</span>
        </>}
      />
      <section className="space-y-2 rounded-xl border bg-card p-4 text-sm">
        <h2 className="text-base font-semibold">本次提成</h2>
        <p className="text-2xl font-semibold tabular-nums">{formatMoney(report.amount)}</p>
        {report.operation.payrollReviewRequired && <p className="text-warning-foreground">待管理员核定</p>}
        {lines.map((line, index) => <p key={index}>{line}</p>)}
        <p className="tabular-nums"><MetaList>{`合格 ${report.reportedCompletedQty}`}{`不良 ${report.defectQty}`}{`返工 ${report.reworkQty}`}</MetaList></p>
        {report.settlementItem && <Link className="inline-flex min-h-11 items-center underline" href={`/worker/salary/${report.settlementItem.settlement.id}`}>查看所属工资单</Link>}
      </section>
      <section className="space-y-3">
        <h2 className="font-semibold">报工与工资问题</h2>
        {report.disputes.some((row) => row.status === 'PENDING') ? <p role="status">问题待处理，请等待管理员回复。</p> : <ReportDisputeForm reportId={report.id} />}
        {report.disputes.length > 0 && (
          <div className="divide-y border-t">
            {report.disputes.map((row) => (
              <article key={row.id} className="space-y-2 py-4 text-sm">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <TaskDisputeStatusBadge status={row.status} />
                  <span className="text-xs text-muted-foreground">{formatDateTimeShanghai(row.createdAt)}</span>
                </div>
                <p className="break-words whitespace-pre-wrap">{row.reason}</p>
                {row.resolution && (
                  <div className="space-y-1 pt-1">
                    <p className="font-medium">管理员回复</p>
                    <p className="break-words whitespace-pre-wrap">{row.resolution}</p>
                    <p className="text-xs text-muted-foreground"><MetaList>{row.resolvedBy?.displayName}{formatDateTimeShanghai(row.resolvedAt)}</MetaList></p>
                  </div>
                )}
              </article>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}

import type { listOrderReportDisputes } from '@/lib/production/report-dispute';
import { ReportDisputeReviewForm } from './ReportDisputeForms';
import { TaskDisputeStatusBadge } from './TaskDisputeStatusBadge';
import { formatDateTimeShanghai } from '@/lib/format/dates';
import { formatMoney } from '@/lib/dashboard/format';
import { MetaList } from '@/components/ui-business';
import { operationLabel } from '@/lib/production/operation-label';

export function ReportDisputeAdminPanel({ disputes, headingLevel = 2 }: { headingLevel?: 2 | 3; disputes: Awaited<ReturnType<typeof listOrderReportDisputes>> }) {
  if (!disputes.length) return null;
  const Heading = headingLevel === 3 ? 'h3' : 'h2';
  return <section aria-label="报工与工资问题" className="space-y-4">
    <Heading className="font-semibold">报工与工资问题</Heading>
    {disputes.map((row) => <article id={`report-dispute-${row.id}`} key={row.id} className="space-y-3 border-t pt-4 text-sm">
      <div className="flex flex-wrap items-center gap-2"><TaskDisputeStatusBadge status={row.status} /><strong><MetaList>{row.report.reporter.displayName}{operationLabel(row.report.operation.operationType, row.report.unit)}</MetaList></strong></div>
      <p><MetaList>{`报工时间 ${formatDateTimeShanghai(row.report.reportedAt)}`}{formatMoney(row.report.amount)}</MetaList></p>
      <p className="break-words whitespace-pre-wrap">{row.reason}</p>
      {row.status === 'PENDING' ? <ReportDisputeReviewForm disputeId={row.id} /> : <div className="space-y-1"><p className="font-medium">处理回复</p><p className="break-words whitespace-pre-wrap">{row.resolution}</p><p className="text-xs text-muted-foreground"><MetaList>{row.resolvedBy?.displayName}{formatDateTimeShanghai(row.resolvedAt)}</MetaList></p></div>}
    </article>)}
  </section>;
}

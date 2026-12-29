import Link from 'next/link';
import type { WorkerSalaryActor } from '@/lib/worker-portal';
import { listWorkerPendingReports } from '@/lib/salary/worker-pending-reports';
import { formatMoney } from '@/lib/dashboard/format';
import { formatDateTimeShanghai } from '@/lib/format/dates';
import { MetaList, StatusBadge } from '@/components/ui-business';
import { PENDING_WAGE_REPORT_STATUS_REGISTRY } from '@/lib/ui/status-registry';
import { AdminPagination } from '@/components/business/admin/AdminDataTable';
import type { TableHrefParams } from '@/lib/admin/table';

const operations = { PARTIAL: '局部烫金', FULL: '专版烫金', PACKING: '包装' };
const entries = { REPORT: '报工', REVERSAL: '冲正', ADJUSTMENT: '人工调整' };
/** otherParams：同页其他列表的筛选与页码，翻页时原样带上。 */
export async function WorkerPendingReports({ actor, from, to, page, otherParams }: {
  actor: WorkerSalaryActor; from?: string; to?: string; page?: string | string[]; otherParams?: TableHrefParams;
}) {
  const result = await listWorkerPendingReports(actor, { from, to, page });
  return <section aria-labelledby="pending-reports-heading" className="min-w-0 space-y-3">
    <h2 id="pending-reports-heading" className="font-semibold">未结算报工{result.total > 0 ? `（${result.total}）` : ''}</h2>
    {result.total === 0 ? <p className="text-sm text-muted-foreground">{from || to ? '所选日期没有未结算报工' : '暂无未结算报工'}</p> : <>
      <ul className="divide-y rounded-xl border bg-card">{result.rows.map((row) => <li key={row.id} className="min-w-0 space-y-1.5 p-4 text-sm">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <p className="worker-wrap-anywhere min-w-0 font-medium">{row.operation.order.orderNo}</p>
          <PendingWageBadge reviewRequired={row.operation.payrollReviewRequired} operationOpen={['PENDING', 'IN_PROGRESS'].includes(row.operation.status)} />
        </div>
        <p className="text-muted-foreground"><MetaList>{operations[row.operation.operationType]}{entries[row.entryType]}{formatDateTimeShanghai(row.reportedAt)}</MetaList></p>
        {row.entryType !== 'ADJUSTMENT' && <p>合格数量：{row.quantity}</p>}
        <p className="worker-wrap-anywhere">{row.entryType === 'ADJUSTMENT' ? '调整金额' : '暂计提成'}：{formatMoney(row.amount)}</p>
        <Link href={`/worker/reports/${row.id}`} className="inline-flex min-h-11 items-center underline">查看明细与反馈</Link>
      </li>)}</ul>
      {result.pageCount > 1 && <AdminPagination basePath="/worker/salary" {...result} pageParam="pendingPage" queryParams={{ ...otherParams, from, to }} />}
    </>}
  </section>;
}

function PendingWageBadge({ reviewRequired, operationOpen }: { reviewRequired: boolean; operationOpen: boolean }) {
  const definition = PENDING_WAGE_REPORT_STATUS_REGISTRY[reviewRequired ? 'REVIEW_REQUIRED' : operationOpen ? 'OPERATION_OPEN' : 'READY'];
  return <StatusBadge tone={definition.tone}>{definition.label}</StatusBadge>;
}

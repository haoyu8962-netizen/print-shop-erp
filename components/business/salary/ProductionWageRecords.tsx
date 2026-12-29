import { AdminPagination } from '@/components/business/admin/AdminDataTable';
import { formatMoney } from '@/lib/dashboard/format';
import type { TableHrefParams } from '@/lib/admin/table';
import Link from 'next/link';
import { MetaList } from '@/components/ui-business';
import type { Role } from '@/generated/prisma/enums';
import { listWorkerPendingWages } from '@/lib/salary/worker-pending-wages';
import { parseStrictYmd } from '@/lib/auth/schemas';
import { Disclosure, DisclosureIndicator, DisclosureSummary } from '@/components/ui/disclosure';
import { formatDateShanghai, formatDateTimeShanghai, formatYmd } from '@/lib/format/dates';

/** otherParams：同页其他列表的筛选与页码，翻页时原样带上。 */
export async function WorkerProductionWages({ actor, from, to, page, otherParams }: { actor: { id: string; role: Role }; from?: string; to?: string; page?: string | string[]; otherParams?: TableHrefParams }) {
  const { rows: wages, ...pagination } = await listWorkerPendingWages(actor, { from: from ? parseStrictYmd(from)! : undefined, to: to ? parseStrictYmd(to)! : undefined, page });
  if (!wages.length) return null;
  return <section className="min-w-0 space-y-3 rounded-xl border bg-card p-4"><h2 className="font-semibold">待结算完工提成</h2><ul className="divide-y">{wages.map(wage => <li className="space-y-1 py-3" key={wage.id}><p><MetaList>{formatYmd(wage.workDate.toISOString().slice(0, 10))}{wage.job.label}</MetaList></p><p className="break-words">{wage.job.order.customName || wage.job.order.orderNo}</p><strong>{wage.amount === null ? '待管理员补录' : formatMoney(wage.amount)}</strong></li>)}</ul>{pagination.pageCount > 1 && <AdminPagination basePath="/worker/salary" {...pagination} pageParam="wagePage" queryParams={{ ...otherParams, from, to }} />}</section>;
}

type WageRow = {
  id: string; workerId: string; workDate: Date; amount: { toString(): string } | null;
  corrected: boolean; completedQty: string | null;
  job: { orderId: string; workerId: string; workOrderVersion: number; label: string; order: { orderNo: string; workOrderVersion: number } };
  entries: { id: string; amount: { toString(): string }; createdAt: Date }[];
};
export function SettledProductionWages({ wages, admin = false }: { wages: WageRow[]; admin?: boolean }) {
  if (!wages.length) return null;
  return <section className="min-w-0 space-y-3 rounded-xl border bg-card p-4">
    <h2 className="font-semibold">完工提成明细（{wages.length}）</h2>
    <ul className="divide-y">{wages.map(wage => {
      const job = wage.job;
      const canViewOrder = admin || (job.workerId === wage.workerId && job.workOrderVersion === job.order.workOrderVersion);
      return <li key={wage.id} className="py-2">
        <Disclosure>
          <DisclosureSummary className="flex-wrap gap-2">
            <span className="break-all">{job.label}</span><strong className="tabular-nums">{wage.amount === null ? '待核定' : formatMoney(wage.amount.toString())}</strong>
            <DisclosureIndicator />
          </DisclosureSummary>
          <div className="space-y-1 py-2 text-sm">
            <p className="break-all">工单 {job.order.orderNo}（v{job.workOrderVersion}）</p>
            <p>生产日期 {formatDateShanghai(wage.workDate)}</p>
            {wage.corrected ? <p>该日登记已更正，没有实际生产</p> : wage.completedQty !== null && <p>工序完工数量 {wage.completedQty} 个</p>}
            {wage.entries.map(entry => <p key={entry.id} className="tabular-nums"><MetaList>{formatDateTimeShanghai(entry.createdAt)}<>提成变动 {formatMoney(entry.amount.toString())}</></MetaList></p>)}
            {canViewOrder && <Link className="inline-flex min-h-11 items-center underline" href={`${admin ? '/orders' : '/worker/orders'}/${job.orderId}`}>查看工单</Link>}
          </div>
        </Disclosure>
      </li>;
    })}</ul>
  </section>;
}

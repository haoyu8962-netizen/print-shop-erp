import { paginationWindow, parsePositiveInt } from '@/lib/admin/table';
import { AdminPagination } from '@/components/business/admin/AdminDataTable';
import type { Prisma } from '@/generated/prisma/client';
import { formatMoney } from '@/lib/dashboard/format';
import Link from 'next/link';
import type { Role } from '@/generated/prisma/enums';
import { db } from '@/lib/db';
import { assertWorkerPortalActor } from '@/lib/production/worker-report-portal';
import { parseStrictYmd } from '@/lib/auth/schemas';
import { Disclosure, DisclosureIndicator, DisclosureSummary } from '@/components/ui/disclosure';
import { formatDateShanghai, formatDateTimeShanghai } from '@/lib/format/dates';

export async function WorkerProductionWages({ actor, from, to, page }: { actor: { id: string; role: Role }; from?: string; to?: string; page?: string | string[] }) {
  await assertWorkerPortalActor(actor);
  const where: Prisma.ProductionWageWhereInput = { workerId: actor.id, settlementId: null,
    ...((from || to) ? { workDate: { ...(from ? { gte: parseStrictYmd(from)! } : {}), ...(to ? { lte: parseStrictYmd(to)! } : {}) } } : {}) };
  const total = await db.productionWage.count({ where });
  const window = paginationWindow(total, parsePositiveInt(page, { defaultValue: 1 }), 20);
  const wages = await db.productionWage.findMany({ where,
    orderBy: [{ workDate: 'desc' }, { id: 'asc' }], skip: window.skip, take: window.take, include: { job: { select: { label: true, orderId: true, order: { select: { orderNo: true, customName: true } } } } } });
  if (!wages.length) return null;
  return <section className="min-w-0 space-y-3 rounded-xl border bg-card p-4"><h2 className="font-semibold">完工提成 · 待结算</h2><ul className="divide-y">{wages.map(wage => <li className="space-y-1 py-3" key={wage.id}><p>{wage.workDate.toISOString().slice(0, 10)} · {wage.job.label}</p><p className="break-words">{wage.job.order.customName || wage.job.order.orderNo}</p><strong>{wage.amount === null ? '待管理员补录' : formatMoney(wage.amount)}</strong></li>)}</ul>{window.pageCount > 1 && <AdminPagination basePath="/worker/salary" total={total} {...window} pageParam="wagePage" queryParams={{ from, to }} />}</section>;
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
            <p className="break-all">工单 {job.order.orderNo} · v{job.workOrderVersion}</p>
            <p>生产日期 {formatDateShanghai(wage.workDate)}</p>
            {wage.corrected ? <p>该日登记已更正，没有实际生产</p> : wage.completedQty !== null && <p>工序完工数量 {wage.completedQty} 个</p>}
            {wage.entries.map(entry => <p key={entry.id} className="tabular-nums">{formatDateTimeShanghai(entry.createdAt)} · 提成变动 {formatMoney(entry.amount.toString())}</p>)}
            {canViewOrder && <Link className="inline-flex min-h-11 items-center underline" href={`${admin ? '/orders' : '/worker/orders'}/${job.orderId}`}>查看工单</Link>}
          </div>
        </Disclosure>
      </li>;
    })}</ul>
  </section>;
}

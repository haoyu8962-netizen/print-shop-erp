import { paginationWindow, parsePositiveInt, type TableHrefParams } from '@/lib/admin/table';
import { AdminPagination } from '@/components/business/admin/AdminDataTable';
import type { Prisma } from '@/generated/prisma/client';
import Link from 'next/link';
import { db } from '@/lib/db';
import type { Role } from '@/generated/prisma/enums';
import { assertWorkerPortalActor } from '@/lib/production/worker-report-portal';
import { productionTaskStyles } from '@/lib/production/task-styles';
import { MetaList } from '@/components/ui-business';
import { ProductionTaskStyles } from './ProductionTaskStyles';
import { WorkerCompletionFeedback } from './WorkerCompletionFeedback';
import { WorkerQuickComplete } from './WorkerQuickComplete';

/** otherParams：同页其他列表的筛选与页码，翻页时原样带上。 */
export async function WorkerProductionJobs({ actor, orderId, query = '', page, otherParams }: { actor: { id: string; role: Role }; orderId?: string; query?: string; page?: string; otherParams?: TableHrefParams }) {
  await assertWorkerPortalActor(actor);
  const search = query.trim().slice(0, 100);
  const matches = { contains: search.replace(/[\\%_]/g, '\\$&'), mode: 'insensitive' as const };
  const where: Prisma.ProductionJobWhereInput = {
    workerId: actor.id, ...(orderId ? { orderId } : {}), status: { in: ['PENDING', 'REQUESTED'] },
    order: { status: { in: ['RELEASED', 'FOILING', 'PACKING'] } },
    ...(search ? { OR: [
      { order: { orderNo: matches } }, { order: { customName: matches } },
      { operation: { sources: { some: { orderItem: { name: matches } } } } },
      { progressStep: { orderItem: { name: matches } } },
    ] } : {}),
  };
  const total = await db.productionJob.count({ where });
  const window = paginationWindow(total, parsePositiveInt(page, { defaultValue: 1 }), 20);
  const jobs = await db.productionJob.findMany({ where, orderBy: [{ order: { isUrgent: 'desc' } }, { createdAt: 'asc' }, { id: 'asc' }], skip: window.skip, take: window.take,
    include: { order: { select: { orderNo: true, customName: true, workOrderVersion: true, items: { select: { id: true, sequence: true, fig: true } } } } } });
  return <WorkerCompletionFeedback>{jobs.length > 0 && <section className="min-w-0 space-y-3" aria-label="已安排的生产"><h2 className="font-semibold">我的生产工单</h2><ul className="divide-y rounded-xl border bg-card">{jobs.filter(job => job.workOrderVersion === job.order.workOrderVersion).map(job => <li key={job.id} className="min-w-0 space-y-3 break-words p-4"><Link href={`/worker/tasks/${job.id}`} className="block min-h-11 space-y-1"><strong>{job.order.customName || job.order.orderNo}</strong><p className="text-sm"><MetaList>{job.label}{`${job.plannedQty.toString()} 个`}{`第 ${job.workOrderVersion} 版`}</MetaList></p><ProductionTaskStyles styles={productionTaskStyles(job.snapshot, job.order.items)} limit={3} /></Link>{job.status === 'REQUESTED' ? <p className="text-sm text-muted-foreground">数量待审批</p> : <WorkerQuickComplete key={`${job.id}:${job.revision}`} job={{ id: job.id, revision: job.revision, plannedQty: job.plannedQty.toString() }} />}</li>)}</ul>{window.pageCount > 1 && <AdminPagination basePath={orderId ? `/worker/orders/${orderId}` : "/worker/tasks"} total={total} {...window} pageParam="productionPage" queryParams={{ ...otherParams, q: query }} />}</section>}</WorkerCompletionFeedback>;
}

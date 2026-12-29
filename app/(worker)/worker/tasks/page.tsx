import { WorkerProductionJobs } from '@/components/business/production/WorkerProductionJobs';
import { firstSearchParam } from '@/lib/admin/table';
import { WorkerTaskFilters } from '@/components/business/production/WorkerTaskFilters';
import { AdminPagination } from '@/components/business/admin/AdminDataTable';
import { operationLabel } from '@/lib/production/operation-label';
import { listWorkerTaskPage } from '@/lib/production/worker-task-page';
import Link from 'next/link';
import { Suspense } from 'react';
import { Inbox } from 'lucide-react';
import { PieceworkOperationType } from '@/generated/prisma/enums';
import { requireSession } from '@/lib/auth/session';
import { EmptyState, MetaList, PageHeader, SectionLoading, StatusBadge } from '@/components/ui-business';
import { UrgentBadge } from '@/components/business/order/UrgentBadge';
import { formatDateShanghai } from '@/lib/format/dates';
import { PRODUCTION_OPERATION_STATUS_REGISTRY } from '@/lib/ui/status-registry';

export const metadata = { title: '生产工序' };

export default async function WorkerTasksPage({ searchParams }: { searchParams: Promise<{ q?: string | string[]; view?: string; page?: string; productionPage?: string }> }) {
  const sp = await searchParams;
  const query = firstSearchParam(sp.q).trim().slice(0, 100);
  const view = sp.view === 'progress' ? 'progress' : 'paid';
  const { user } = await requireSession();
  const actor = { id: user.id, role: user.role };
  // 两块取数互不依赖：各自一个 Suspense 分区并行加载，key 随筛选变化以重新显示加载态。

  return (
    <div className="min-w-0 space-y-4">
      <PageHeader size="worker" title="生产工序" className="worker-wrap-anywhere" />

      {/* 两张列表各翻各的页：链接只替换本列表页码，保留搜索、任务范围和另一列表的页码。 */}
      <Suspense key={`jobs|${query}|${sp.productionPage ?? ''}`} fallback={<SectionLoading label="已安排的生产" />}>
        <WorkerProductionJobs actor={actor} query={query} page={sp.productionPage} otherParams={{ view: sp.view === 'progress' ? 'progress' : undefined, page: sp.page }} />
      </Suspense>
      <h2 className="font-semibold">其他可报工工序</h2>
      <WorkerTaskFilters query={query} view={view} productionPage={sp.productionPage} />
      <Suspense key={`ops|${view}|${query}|${sp.page ?? ''}`} fallback={<SectionLoading label="工序" />}>
        <OtherOperations actor={actor} view={view} query={query} page={sp.page} productionPage={sp.productionPage} />
      </Suspense>
    </div>
  );
}

async function OtherOperations({ actor, view, query, page: pageParam, productionPage }: { actor: Parameters<typeof listWorkerTaskPage>[0]; view: 'paid' | 'progress'; query: string; page?: string; productionPage?: string }) {
  const page = await listWorkerTaskPage(actor, { view, q: query, page: pageParam });
  const { operations, progressSteps } = page;

  return (
    <>
      {operations.length === 0 && progressSteps.length === 0 ? (
        <EmptyState
          icon={Inbox}
          title="暂无其他待处理工序"
        />
      ) : (
        <ul className="divide-y overflow-hidden rounded-xl border bg-card">
          {operations.map((operation) => {
            const statusDefinition =
              PRODUCTION_OPERATION_STATUS_REGISTRY[operation.status];
            return (
              <li key={operation.id}>
                <Link
                  href={`/worker/tasks/${operation.id}`}
                  className="block min-h-11 min-w-0 p-4 transition hover:bg-muted/40 focus-visible:-outline-offset-2"
                >
                  <div className="flex min-w-0 flex-wrap items-center gap-2">
                    <span className="font-sans text-sm tabular-nums">
                      {operation.orderNo}
                    </span>
                    {operation.isUrgent ? <UrgentBadge /> : null}
                    <StatusBadge
                      tone={statusDefinition.tone}
                      dot={statusDefinition.dot}
                    >
                      {statusDefinition.label}
                    </StatusBadge>
                  </div>
                  <h3 className="worker-wrap-anywhere mt-2 font-semibold">
                    {operationLabel(operation.operationType, operation.unit)}
                  </h3>
                  {operation.sourceLabels?.map((label, index) => <p key={index} className="worker-wrap-anywhere mt-1">{label}</p>)}
                  {operation.customName ? (
                    <p className="worker-wrap-anywhere mt-1 text-sm">
                      {operation.customName}
                    </p>
                  ) : null}
                  <TaskProgressLine
                    completed={operation.completedQty}
                    planned={operation.plannedCompletedQty}
                    promisedDate={operation.promisedDate}
                    payrollPasses={operation.operationType === PieceworkOperationType.PARTIAL ? operation.payrollPassCount : null}
                  />
                </Link>
              </li>
            );
          })}
          {progressSteps.map((step) => {
            const statusDefinition =
              PRODUCTION_OPERATION_STATUS_REGISTRY[step.status];
            return (
              <li key={step.id}>
                <Link
                  href={`/worker/tasks/${step.id}`}
                  className="block min-h-11 min-w-0 p-4 transition hover:bg-muted/40 focus-visible:-outline-offset-2"
                >
                  <div className="flex min-w-0 flex-wrap items-center gap-2">
                    <span className="font-sans text-sm tabular-nums">
                      {step.orderNo}
                    </span>
                    {step.isUrgent ? <UrgentBadge /> : null}
                    <StatusBadge
                      tone={statusDefinition.tone}
                      dot={statusDefinition.dot}
                    >
                      {statusDefinition.label}
                    </StatusBadge>
                  </div>
                  <h3 className="worker-wrap-anywhere mt-2 font-semibold">
                    {step.craftName}
                  </h3>
                  <p className="worker-wrap-anywhere mt-1 text-sm">
                    #{step.orderItemSequence} {step.orderItemName}
                  </p>
                  <TaskProgressLine completed={step.completedQty} planned={step.plannedQty} promisedDate={step.promisedDate} />
                </Link>
              </li>
            );
          })}
        </ul>
      )}
      {page.pageCount > 1 && <AdminPagination basePath="/worker/tasks" {...page} queryParams={{ q: query, view, productionPage }} />}
    </>
  );
}

function TaskProgressLine({ completed, planned, promisedDate, payrollPasses = null }: {
  completed: string | number;
  planned: string | number;
  promisedDate: Date | null;
  payrollPasses?: number | null;
}) {
  return (
    <div className="worker-wrap-anywhere mt-2 flex min-w-0 flex-wrap items-baseline justify-between gap-x-4 gap-y-1 text-sm">
      <span className="tabular-nums">
        <MetaList>
          {`已完成 ${completed} / ${planned}`}
          {payrollPasses !== null ? `每个计薪 ${payrollPasses} 次` : null}
        </MetaList>
      </span>
      {promisedDate ? <span className="tabular-nums text-muted-foreground">交期 {formatDateShanghai(promisedDate)}</span> : null}
    </div>
  );
}

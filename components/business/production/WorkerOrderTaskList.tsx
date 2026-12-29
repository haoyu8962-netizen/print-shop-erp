import Link from 'next/link';
import { ChevronRight } from 'lucide-react';
import { ProductionOperationStatus } from '@/generated/prisma/enums';
import { MetaList, StatusBadge } from '@/components/ui-business';
import { Disclosure, DisclosureIndicator, DisclosureSummary } from '@/components/ui/disclosure';
import { PRODUCTION_OPERATION_STATUS_REGISTRY } from '@/lib/ui/status-registry';

export type WorkerOrderTaskCard = {
  id: string;
  title: string;
  sources: Array<{ name: string; perPackage?: string }>;
  status: ProductionOperationStatus;
  planned: string;
  completed: string;
  remaining: string;
  unit: '个' | '袋' | '盒';
  myAmount?: string;
  /** 他岗位的进度：本人打不开报工页，只展示不链接。 */
  readOnly?: boolean;
};

export function WorkerOrderTaskList({
  reporterName,
  laneLabel,
  closedNotice = null,
  operations,
  progressSteps,
}: {
  reporterName: string;
  laneLabel: string;
  /** 工单暂停或结束时的说明；有说明时工序只能查看进度。 */
  closedNotice?: string | null;
  operations: WorkerOrderTaskCard[];
  progressSteps: WorkerOrderTaskCard[];
}) {
  const open = closedNotice === null;
  const grouped = progressSteps.length > 0;
  return (
    <section className="min-w-0 space-y-4" aria-label={open ? '选择报工工序' : '工序进度'}>
      <div className="space-y-1">
        <h2 className="font-semibold">{open ? '选择本次报工工序' : '工序进度'}</h2>
        {closedNotice ? <p className="worker-wrap-anywhere text-sm font-medium">{closedNotice}</p> : null}
        <p className="worker-wrap-anywhere text-sm text-muted-foreground">
          <MetaList>{`报工人：${reporterName}`}{laneLabel}</MetaList>
        </p>
      </div>
      <TaskGroup title="本岗位计件工序" showTitle={grouped} tasks={operations} paid open={open} />
      {grouped ? (
        <TaskGroup title="共享生产进度（不计薪）" showTitle tasks={progressSteps} paid={false} open={open} />
      ) : null}
    </section>
  );
}

function isUnfinished(task: WorkerOrderTaskCard) {
  return task.status === ProductionOperationStatus.PENDING ||
    task.status === ProductionOperationStatus.IN_PROGRESS;
}

function TaskGroup({ title, showTitle, tasks, paid, open }: {
  title: string;
  /** 只有一组时标题与上方重复，仅保留给读屏的分组名。 */
  showTitle: boolean;
  tasks: WorkerOrderTaskCard[];
  paid: boolean;
  open: boolean;
}) {
  const unfinished = tasks.filter(isUnfinished);
  const finished = tasks.filter((task) => !isUnfinished(task));
  return (
    <section className="min-w-0 space-y-3" aria-label={title}>
      {showTitle ? <h3 className="text-sm font-semibold">{title}</h3> : null}
      {unfinished.length > 0 ? <TaskRows tasks={unfinished} paid={paid} open={open} /> : (
        <p role="status" className="text-sm text-muted-foreground">
          {tasks.length > 0 ? '本组工序已完成，暂无待报工任务。' : '当前工单没有本岗位计件工序。'}
        </p>
      )}
      {finished.length > 0 ? (
        <Disclosure>
          <DisclosureSummary className="gap-3">
            已完成工序（{finished.length}）
            <DisclosureIndicator />
          </DisclosureSummary>
          <div className="mt-2">
            <TaskRows tasks={finished} paid={paid} open={open} />
          </div>
        </Disclosure>
      ) : null}
    </section>
  );
}

type TaskRowProps = { task: WorkerOrderTaskCard; paid: boolean; open: boolean };

function TaskRows({ tasks, paid, open }: { tasks: WorkerOrderTaskCard[]; paid: boolean; open: boolean }) {
  return (
    <ul className="divide-y overflow-hidden rounded-xl border bg-card">
      {tasks.map((task) => <li key={task.id}><TaskRow task={task} paid={paid} open={open} /></li>)}
    </ul>
  );
}

function TaskRow({ task, paid, open }: TaskRowProps) {
  const body = <TaskRowBody task={task} paid={paid} open={open} />;
  if (task.readOnly) {
    return <div className="worker-wrap-anywhere min-w-0 bg-muted/20 p-4">{body}</div>;
  }
  return (
    <Link
      href={`/worker/tasks/${encodeURIComponent(task.id)}`}
      className="worker-wrap-anywhere block min-h-11 min-w-0 p-4 hover:bg-muted/40 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
    >
      {body}
    </Link>
  );
}

function TaskRowBody({ task, paid, open }: TaskRowProps) {
  const status = PRODUCTION_OPERATION_STATUS_REGISTRY[task.status];
  return (
    <>
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
        <strong className="font-semibold">{task.title}</strong>
        <StatusBadge tone={status.tone} dot={status.dot}>{status.label}</StatusBadge>
      </div>
      <div className="mt-1 space-y-0.5 text-sm text-muted-foreground">
        {task.sources.map((source, index) => (
          <p key={index} className="flex items-baseline justify-between gap-4">
            <span className="min-w-0">{source.name}</span>
            {source.perPackage ? <span className="shrink-0">{source.perPackage}</span> : null}
          </p>
        ))}
      </div>
      <p className="mt-3 flex flex-wrap items-baseline gap-x-4 gap-y-1 text-sm tabular-nums">
        <span>剩余 <strong>{task.remaining}</strong> {task.unit}</span>
        <span className="text-muted-foreground">计划 {task.planned}</span>
        <span className="text-muted-foreground">已报合格 {task.completed}</span>
      </p>
      <div className="mt-2 flex flex-wrap items-center justify-between gap-2 text-sm">
        {paid ? <span className="text-muted-foreground">我的已报计件 {task.myAmount ?? '—'}</span> : null}
        {task.readOnly
          ? <span className="text-muted-foreground">由其他岗位报工</span>
          : (
            <span className="ml-auto inline-flex items-center gap-1 font-medium">
              {open && isUnfinished(task) ? '进入报工' : '查看进度'}
              <ChevronRight aria-hidden="true" className="size-4" />
            </span>
          )}
      </div>
    </>
  );
}

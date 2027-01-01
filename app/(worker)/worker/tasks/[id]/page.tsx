import { WorkerCompletionDetail } from '@/components/business/production/WorkerCompletionDetail';
import { WorkerOperationSources } from '@/components/business/production/WorkerOperationSources';
import { formatFoilColors } from '@/lib/order/foil-colors';
import { orderItemFigure } from '@/lib/order/item-figure';
import { resolveReporterPieceworkRate } from '@/lib/salary/piecework-rate-selection';
import { PieceworkPricingError } from '@/lib/salary/piecework-pricing';
import { db } from '@/lib/db';
import { databaseClockNow } from '@/lib/background-jobs/clock';
import { PieceworkRateUnit } from '@/generated/prisma/enums';
import { listWorkerTaskDisputes } from '@/lib/production/task-dispute';
import { TaskDisputePanel } from '@/components/business/production/TaskDisputePanel';
import Decimal from 'decimal.js';
import Link from 'next/link';
import { notFound, redirect } from 'next/navigation';
import {
  PieceworkOperationType,
  ProductionOperationStatus,
  TaskStatus,
  WorkerType,
} from '@/generated/prisma/enums';
import { requireSession } from '@/lib/auth/session';
import {
  getProductionOperationForReporter,
  getProductionProgressForReporter,
} from '@/lib/production/operation-portal';
import { operationLabel, operationQuantityUnit } from '@/lib/production/operation-label';
import { getLegacyProductionTaskDetail } from '@/lib/production/legacy-task-reader';
import { defaultReportBatch } from '@/lib/production/report-batch';
import { reportingClosedNotice } from '@/lib/production/reportable-order';
import { OperationReportingError } from '@/lib/production/operation-reporting';
import {
  OperationReportForm,
  ProgressReportForm,
} from '@/components/business/production/OperationReportForm';
import { DesignImageGallery } from '@/components/business/order/DesignImageGallery';
import { HighlightedRemark } from '@/components/business/order/HighlightedRemark';
import { UrgentBadge } from '@/components/business/order/UrgentBadge';
import { MetaList, PageHeader, StatusBadge } from '@/components/ui-business';
import { WorkerFactList } from '@/components/business/production/WorkerFactList';
import { signDesignReadUrl } from '@/lib/oss/read-url';
import { formatDateShanghai } from '@/lib/format/dates';
import { formatMoney } from '@/lib/dashboard/format';
import { formatUnitPrice } from '@/lib/format/unit-price';
import { workerItemPaperLabel, workerItemSpecificationLabel } from '@/lib/production/worker-item-facts';
import { PRODUCTION_OPERATION_STATUS_REGISTRY } from '@/lib/ui/status-registry';

type PageProps = { params: Promise<{ id: string }>; searchParams: Promise<{ reportBatch?: string | string[] }> };

export const metadata = { title: '生产工序' };

async function readWorkerRate(workerId: string, operation: NonNullable<Awaited<ReturnType<typeof getProductionOperationForReporter>>>) {
  try {
    const currentRate = await resolveReporterPieceworkRate(db, workerId, operation.operationType, operation.unit as PieceworkRateUnit, await databaseClockNow(db));
    return { currentRate, rateError: '' };
  } catch (error) {
    if (!(error instanceof PieceworkPricingError)) throw error;
    return { currentRate: null, rateError: error.message };
  }
}

export default async function WorkerTaskDetailPage({ params, searchParams }: PageProps) {
  const { user } = await requireSession();
  const { id } = await params;
  const requestedBatch = (await searchParams)?.reportBatch;
  const actor = { id: user.id, role: user.role };
  const assigned = await db.productionJob.findFirst({ where: { OR: [{ id }, { operationId: id }, { progressStepId: id }] }, select: { id: true } });
  if (assigned) return <WorkerCompletionDetail id={assigned.id} actor={actor} />;
  let operation: Awaited<ReturnType<typeof getProductionOperationForReporter>> =
    null;
  try {
    operation = await getProductionOperationForReporter(id, actor);
  } catch (error) {
    // 旧工资/审计链接可能属于新计件域未定义的历史任务。
    // 只在账号没有新工序 lane 时允许继续查旧任务；其他报工错误不吞。
    if (
      !(error instanceof OperationReportingError) ||
      error.code !== 'ACCOUNT_NOT_AUTHORIZED'
    ) {
      throw error;
    }
  }
  if (operation) {
    const closedNotice = reportingClosedNotice(operation.orderStatus);
    const reportable = closedNotice === null && isUnfinished(operation.status);
    const reportBatch = reportable ? await pinnedReportBatch(id, requestedBatch, 'operation', user.id) : '0';
    const { currentRate, rateError } = await readWorkerRate(user.id, operation);
    const label = operationLabel(operation.operationType, operation.unit);
    const quantityUnit = operationQuantityUnit(operation.unit);
    const packagingGroups = operation.sources.flatMap((source) => source.packagingGroup ? [`包装组 #${source.packagingGroup.sequence}`] : []);
    const setupUnit = operation.operationType === PieceworkOperationType.FULL ? '色' : '次';
    const hasFoilTiers = currentRate?.rule.smallOrderAmount != null && currentRate.rule.setupAmount != null;
    const remainingQty = Decimal.max(
      new Decimal(operation.plannedCompletedQty).minus(operation.completedQty),
      0,
    ).toString();
    const workOrderProgressRemainingQty = Decimal.max(
      new Decimal(operation.workOrderTotalQty).minus(
        operation.workOrderProgressQty,
      ),
      0,
    ).toString();
    return (
      <div className="min-w-0 space-y-6">
        <PageHeader
          size="worker"
          className="worker-wrap-anywhere"
          back={{ href: `/worker/orders/${operation.orderId}`, label: '返回工序工单' }}
          eyebrow={<span className="font-sans tabular-nums">{operation.orderNo}</span>}
          status={<>{operation.isUrgent ? <UrgentBadge /> : null}<OperationStatusBadge status={operation.status} /></>}
          title={packagingGroups.length > 0 ? `${label}（${packagingGroups.join('、')}）` : label}
          subtitle={<>
            {operation.customName ? <span className="block text-sm font-semibold text-foreground">{operation.customName}</span> : null}
            <span className="block">
              <MetaList>
                {`计划 ${operation.plannedCompletedQty} ${quantityUnit}`}
                {operation.promisedDate ? `交期 ${formatDateShanghai(operation.promisedDate)}` : null}
              </MetaList>
            </span>
          </>}
        />

        <ClosedNotice text={closedNotice} />
        <WorkerOperationSources sources={operation.sources} packageUnit={quantityUnit} />

        {reportable ? (
          <section className="rounded-xl border bg-card p-4 shadow-sm">
            <h2 className="mb-3 font-semibold">扫码报工</h2>
            <WorkerFactList className="mb-4" rows={[
              { label: '报工人', value: user.displayName },
              operation.operationType === PieceworkOperationType.PARTIAL ? { label: '计薪过版次数', value: `${operation.payrollPassCount} 次` } : null,
              currentRate && { label: '本人适用工价', value: `${formatUnitPrice(currentRate.rule.amount.toString())}/${operation.unit === 'PER_PASS' ? '下' : quantityUnit}（${currentRate.source === 'PERSONAL' ? '个人工价' : '统一工价'}，第 ${currentRate.book.version} 版）` },
              ...(currentRate?.rule.smallOrderAmount != null && currentRate.rule.setupAmount != null ? [
                { label: '1–1000 个（含装版）', value: `${formatUnitPrice(currentRate.rule.smallOrderAmount.toString())}/${setupUnit}` },
                { label: '1001 个及以上装版费', value: `${formatUnitPrice(currentRate.rule.setupAmount.toString())}/${setupUnit}` },
              ] : []),
            ]} />
            {hasFoilTiers ? (
              <p className="mb-4 text-sm text-muted-foreground">
                按本工序各款式的总件数分档，不按本次报工数量。1–1000 个的固定工资或 1001 个及以上的装版费只在首次报工时计入。
              </p>
            ) : null}
            {currentRate ? (
            <OperationReportForm
              quantityUnit={quantityUnit}
              context={[
                [operation.orderNo, label],
                ...operation.sources.flatMap((source) => source.item
                  ? [[source.item.name, workerItemSpecificationLabel(source.item) ?? '', formatFoilColors([...new Set([...source.item.frontFoilColors, ...source.item.backFoilColors])])].filter(Boolean)]
                  : []),
                ...(operation.operationType === 'PARTIAL' ? [[`计薪过版 ${operation.payrollPassCount} 次`]] : []),
              ]}
              operationId={operation.id}
              payrollRevision={operation.payrollRevision}
              rateKey={currentRate.key}
              key={reportBatch}
              idempotencyKey={`batch:${reportBatch}`}
              remainingQty={remainingQty}
              workOrderProgressRemainingQty={workOrderProgressRemainingQty}
            />
            ) : <p role="alert" className="text-sm text-destructive">{rateError}</p>}
          </section>
        ) : null}

        <Link href={`/worker/reports?operationId=${operation.id}`} className="inline-flex min-h-11 items-center text-sm underline">查看我的报工记录与问题反馈</Link>
        <section>
          <h2 className="font-semibold">工序进度</h2>
          <dl className="mt-3 grid grid-cols-2 gap-3">
            <Metric label="合格完成" value={operation.completedQty} />
            <Metric label="不良记录" value={operation.defectQty} />
            <Metric label="返工记录" value={operation.reworkQty} />
            <Metric
              label={
                operation.operationType === PieceworkOperationType.PACKING
                  ? '打包工单进度'
                  : '烫金工单进度'
              }
              value={`${operation.workOrderProgressQty} / ${operation.workOrderTotalQty}`}
            />
          </dl>
        </section>

        <PackagingAndOrderNotes packageRequirement={operation.packageRequirement} orderRemark={operation.orderRemark} />
      </div>
    );
  }

  const progress = await getProductionProgressForReporter(id, actor);
  if (progress) {
    const closedNotice = reportingClosedNotice(progress.orderStatus);
    const reportable = closedNotice === null && isUnfinished(progress.status);
    const reportBatch = reportable ? await pinnedReportBatch(id, requestedBatch, 'progress', user.id) : '0';
    const remainingQty = Decimal.max(
      new Decimal(progress.plannedQty).minus(progress.completedQty),
      0,
    ).toString();
    return (
      <div className="min-w-0 space-y-6">
        <PageHeader
          size="worker"
          className="worker-wrap-anywhere"
          back={{ href: `/worker/orders/${progress.orderId}`, label: '返回工序工单' }}
          eyebrow={<span className="font-sans tabular-nums">{progress.orderNo}</span>}
          status={<>{progress.isUrgent ? <UrgentBadge /> : null}<OperationStatusBadge status={progress.status} /><StatusBadge tone="neutral">不计薪</StatusBadge></>}
          title={progress.craftName}
          subtitle={<>
            <span className="block text-foreground">#{progress.orderItemFigure} {progress.orderItemName}</span>
            <span className="block">
              <MetaList>
                {`计划 ${progress.plannedQty} 个`}
                {progress.promisedDate ? `交期 ${formatDateShanghai(progress.promisedDate)}` : null}
              </MetaList>
            </span>
          </>}
        />

        <ClosedNotice text={closedNotice} />
        {reportable ? (
          <section className="rounded-xl border bg-card p-4 shadow-sm">
            <h2 className="mb-3 font-semibold">扫码报进度</h2>
            <ProgressReportForm
              progressStepId={progress.id}
              key={reportBatch}
              idempotencyKey={`batch:${reportBatch}`}
              remainingQty={remainingQty}
            />
          </section>
        ) : null}

        <section>
          <h2 className="font-semibold">工序进度</h2>
          <dl className="mt-3 grid grid-cols-2 gap-3">
            <Metric label="合格完成" value={progress.completedQty} />
            <Metric label="不良记录" value={progress.defectQty} />
            <Metric label="返工记录" value={progress.reworkQty} />
          </dl>
        </section>

        <PackagingAndOrderNotes packageRequirement={progress.packageRequirement} orderRemark={progress.orderRemark} />

        <article className="min-w-0 space-y-3">
          <h2 className="worker-wrap-anywhere min-w-0 font-semibold">
            #{progress.orderItemFigure} {progress.item.name}
          </h2>
          <WorkerFactList rows={[
            { label: '规格', value: workerItemSpecificationLabel(progress.item) ?? '未填' },
            { label: '纸张', value: workerItemPaperLabel(progress.item) ?? '未填' },
            { label: '款式数量', value: `${progress.item.quantity} 个` },
          ]} />
          {progress.item.remark ? (
            <HighlightedRemark>{progress.item.remark}</HighlightedRemark>
          ) : null}
          <DesignImageGallery
            images={progress.item.designs.map((design) => ({
              ...design,
              fileUrl: signDesignReadUrl(design.fileUrl),
              previewUrl: signDesignReadUrl(design.fileUrl, process.env, { gallery: true }),
            }))}
          />
        </article>
      </div>
    );
  }

  return renderLegacyTaskDetail(id, actor);
}

// 扫码、任务列表和工单页的入口都不带批次号。缺省批次按本人已有报工条数推导并固定进地址栏：
// 刷新同一地址沿用同一批（重提去重），报成功后重新进入得到新批（同量第二批照常入账）。
// 地址栏里的批次号只接受不大于当前条数的（即曾经推导过的），更大的改回推导值，否则写入后
// 会被之后推导出的批次撞上。
async function pinnedReportBatch(
  id: string,
  requested: string | string[] | undefined,
  kind: 'operation' | 'progress',
  reporterId: string,
): Promise<string> {
  const derived = await defaultReportBatch(kind, id, reporterId);
  if (typeof requested === 'string' && /^(0|[1-9]\d{0,8})$/.test(requested) && Number(requested) <= derived) return requested;
  redirect(`/worker/tasks/${encodeURIComponent(id)}?reportBatch=${derived}`);
}

// 旧任务分支单独成函数：WorkerTaskDetailPage 已贴着 300 行的架构门禁阈值。
async function renderLegacyTaskDetail(
  id: string,
  actor: Parameters<typeof getLegacyProductionTaskDetail>[1],
) {
  const legacyTask = await getLegacyProductionTaskDetail(id, actor);
  if (!legacyTask) notFound();
  return <LegacyTaskDetail task={legacyTask} disputes={await listWorkerTaskDisputes(id, actor)} />;
}

function isUnfinished(status: ProductionOperationStatus): boolean {
  return status === ProductionOperationStatus.PENDING || status === ProductionOperationStatus.IN_PROGRESS;
}

function PackagingAndOrderNotes({ packageRequirement, orderRemark }: { packageRequirement: string | null; orderRemark: string | null }) {
  if (!packageRequirement && !orderRemark) return null;
  return (
    <section className="space-y-2">
      <h2 className="font-semibold">包装与工单备注</h2>
      <WorkerFactList rows={[
        packageRequirement ? { label: '包装补充说明', value: packageRequirement } : null,
        orderRemark ? { label: '工单备注', value: orderRemark } : null,
      ]} />
    </section>
  );
}

function ClosedNotice({ text }: { text: string | null }) {
  return text ? <p className="text-sm font-medium">{text}</p> : null;
}

function OperationStatusBadge({
  status,
}: {
  status: ProductionOperationStatus;
}) {
  const definition = PRODUCTION_OPERATION_STATUS_REGISTRY[status];
  return (
    <StatusBadge tone={definition.tone} dot={definition.dot}>
      {definition.label}
    </StatusBadge>
  );
}

function LegacyTaskDetail({
  task,
  disputes,
}: {
  task: NonNullable<Awaited<ReturnType<typeof getLegacyProductionTaskDetail>>>;
  disputes: Awaited<ReturnType<typeof listWorkerTaskDisputes>>;
}) {
  return (
    <div className="min-w-0 space-y-6">
      <PageHeader
        size="worker"
        className="worker-wrap-anywhere"
        back={{ href: '/worker/salary?view=history-daily', label: '返回历史日薪档案' }}
        eyebrow={<span className="font-sans tabular-nums">{task.orderItem.order.orderNo}</span>}
        status={<>{task.orderItem.order.isUrgent ? <UrgentBadge /> : null}<StatusBadge tone="neutral">历史任务</StatusBadge></>}
        title={`#${orderItemFigure(task.orderItem)} ${task.orderItem.name}`}
        subtitle={task.craft.name}
      />
      <section>
        <h2 className="font-semibold">历史完工记录</h2>
        <dl className="mt-3 grid grid-cols-2 gap-3">
          <Metric label="计划数量" value={task.plannedQty} />
          <Metric label="合格数" value={task.completedQty} />
          <Metric label="不良数" value={task.defectQty} />
          <Metric label="返工数" value={task.reworkQty} />
          {task.workerType === WorkerType.MACHINE ? (
            <Metric label="历史计件金额" value={formatMoney(task.pieceworkAmount)} />
          ) : null}
          <Metric
            label="旧任务状态"
            value={
              task.status === TaskStatus.COMPLETED
                ? '已完工'
                : task.status === TaskStatus.CANCELLED
                  ? '已取消'
                  : '历史在途'
            }
          />
        </dl>
      </section>
      <TaskDisputePanel taskId={task.id} disputes={disputes} />
      {task.orderItem.remark ? (
        <HighlightedRemark>{task.orderItem.remark}</HighlightedRemark>
      ) : null}
      <DesignImageGallery
        images={task.orderItem.designs.map((design) => ({
          ...design,
          fileUrl: signDesignReadUrl(design.fileUrl),
          previewUrl: signDesignReadUrl(design.fileUrl, process.env, { gallery: true }),
        }))}
      />
    </div>
  );
}

function Metric({ label, value }: { label: string; value: string | number }) {
  return (
    <div className="min-w-0">
      <dt className="text-sm text-muted-foreground">{label}</dt>
      <dd className="worker-wrap-anywhere font-sans tabular-nums">{value}</dd>
    </div>
  );
}

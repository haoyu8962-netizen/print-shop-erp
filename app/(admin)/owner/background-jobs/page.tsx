import Link from 'next/link';
import { AdminPagination } from '@/components/business/admin/AdminDataTable';
import { parsePositiveInt } from '@/lib/admin/table';
import { BackgroundJobActionButton } from '@/components/business/admin/BackgroundJobActionButton';
import { buttonVariants } from '@/components/ui/button';
import { MetaList, PageHeader, StatCard, StatGroup, StatusBadge as UiStatusBadge, TableEmptyState, TableScrollArea } from '@/components/ui-business';
import { requirePermission } from '@/lib/auth/permissions';
import { listBackgroundJobs } from '@/lib/background-jobs/repository';
import { getBackgroundJobHealth } from '@/lib/background-jobs/health';
import {
  backgroundJobExportRequestPage,
  backgroundJobOperatorAction,
} from '@/lib/background-jobs/operator-action';
import { backgroundJobFailureSummary } from '@/lib/background-jobs/result-summary';
import {
  cancelBackgroundJobAction,
  retryBackgroundJobAction,
} from '@/actions/background-jobs';
import { BackgroundJobStatus } from '@/generated/prisma/enums';
import { formatDateTimeShanghai } from '@/lib/format/dates';
import { BACKGROUND_JOB_STATUS_REGISTRY } from '@/lib/ui/status-registry';
import {
  backgroundJobQueueLabel,
  backgroundJobTypeLabel,
} from '@/lib/background-jobs/labels';

export const metadata = { title: '后台任务' };
export const dynamic = 'force-dynamic';

export default async function BackgroundJobsPage({ searchParams }: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  await requirePermission('ops:jobs:manage');
  const query = await searchParams;
  const failedOnly = query.status === 'failed';
  const page = parsePositiveInt(query.page, { defaultValue: 1, min: 1 });
  const pageSize = parsePositiveInt(query.pageSize, { defaultValue: 100, min: 5, max: 100 });
  const [jobsPage, health] = await Promise.all([
    listBackgroundJobs(page, pageSize, failedOnly),
    getBackgroundJobHealth(),
  ]);
  const jobs = jobsPage.rows;

  return (
    <div className="space-y-6">
      <PageHeader
        title="后台任务"
      />

      <StatGroup className="grid-cols-2 lg:grid-cols-4">
        <StatCard label="轻任务待处理" value={`${health.pending.LIGHT}`} />
        <StatCard label="重任务待处理" value={`${health.pending.HEAVY}`} />
        <StatCard label="执行中" value={`${health.running}`} />
        <Link href="/owner/background-jobs?status=failed" aria-label="查看失败的后台任务" className="grid items-stretch focus-visible:outline-2 focus-visible:outline-ring"><StatCard
          label="24 小时内失败"
          value={`${health.deadLast24h}`}
          // 只有非通知类死信才标红：企业微信抖一次就能产出上百条通知死信，
          // 一直红着反而让人对这个数字脱敏。通知的部分放在副标里。
          className={health.deadLast24h - health.deadNotificationLast24h > 0 ? 'text-destructive' : undefined}
          hint={
            health.deadNotificationLast24h > 0
              ? `其中通知 ${health.deadNotificationLast24h} 条（见推送日志）`
              : undefined
          }
        /></Link>
      </StatGroup>

      {health.activeWorkers.length ? (
        <section className="space-y-1 text-sm">
          <h2 className="font-medium">在线的后台处理进程</h2>
          <ul className="space-y-1">
            {health.activeWorkers.map((worker, index) => (
              <li key={`${worker.queue}-${index}`}>
                <MetaList>
                  {backgroundJobQueueLabel(worker.queue)}
                  {`最近心跳 ${formatDateTimeShanghai(worker.lastSeenAt)}`}
                  {worker.queue === 'HEAVY'
                    ? `PDF ${worker.pdfReady === true ? '可用' : worker.pdfReady === false ? '暂不可用' : '状态未知'}`
                    : null}
                </MetaList>
              </li>
            ))}
          </ul>
        </section>
      ) : (
        <p className="text-sm text-destructive">未检测到在线的后台处理进程</p>
      )}

      <TableScrollArea label="后台任务列表" className="rounded-xl border bg-card shadow-sm">
        <table className="w-full text-sm">
          <thead className="border-b bg-muted/40 text-xs text-muted-foreground">
            <tr>
              <th className="px-3 py-2 text-left">创建时间</th>
              <th className="px-3 py-2 text-left">类型</th>
              <th className="px-3 py-2 text-left">队列</th>
              <th className="px-3 py-2 text-left">状态</th>
              <th className="px-3 py-2 text-right">尝试次数</th>
              <th className="px-3 py-2 text-left">失败原因</th>
              <th className="px-3 py-2 text-right">操作</th>
            </tr>
          </thead>
          <tbody className="divide-y">
            {jobs.length === 0 ? (
              <TableEmptyState colSpan={7} title="暂无后台任务" />
            ) : null}
            {jobs.map((job) => (
              <tr key={job.id}>
                <td className="px-3 py-2 text-xs">{formatDateTimeShanghai(job.createdAt)}</td>
                <td className="px-3 py-2 text-xs">{backgroundJobTypeLabel(job.type)}</td>
                <td className="px-3 py-2 text-xs">{backgroundJobQueueLabel(job.queue)}</td>
                <td className="px-3 py-2"><JobStatus status={job.status} /></td>
                <td className="px-3 py-2 text-right font-sans text-xs tabular-nums">{job.attempts}/{job.maxAttempts}</td>
                {/* 通知的永久性投递失败让 job 正常 SUCCEEDED（重试也是同样
                    结果），证据只在 result 里 —— 这里把它提上来，别让一行
                    「一条都没送到」的任务在 ops 页看起来全绿。 */}
                <td className="px-3 py-2 font-mono text-xs text-muted-foreground">{backgroundJobFailureSummary(job) ?? '—'}</td>
                <td className="px-3 py-2 text-right">
                  <JobOperation job={job} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </TableScrollArea>
      {failedOnly ? <Link className={buttonVariants({ variant: 'outline' })} href="/owner/background-jobs">查看全部任务</Link> : null}
      {jobsPage.total > 0 ? (
        <AdminPagination basePath="/owner/background-jobs" page={jobsPage.page}
          pageCount={jobsPage.pageCount} total={jobsPage.total} queryParams={{ status: failedOnly ? 'failed' : undefined, pageSize }} />
      ) : null}
    </div>
  );
}

function JobOperation({ job }: {
  job: {
    id: string;
    type: string;
    status: BackgroundJobStatus;
    lastErrorCode: string | null;
    notificationEvent: string | null;
  };
}) {
  const operation = backgroundJobOperatorAction(job);
  if (operation === 'RESOLVE_NOTIFICATION') {
    return (
      <Link
        href="/owner/notifications"
        className={buttonVariants({ variant: 'outline', size: 'xs' })}
      >
        核对推送
      </Link>
    );
  }
  const exportPage = operation === 'REQUEST_NEW_EXPORT'
    ? backgroundJobExportRequestPage(job.type)
    : undefined;
  if (exportPage) {
    return (
      <Link
        href={exportPage.href}
        className={buttonVariants({ variant: 'outline', size: 'xs' })}
        aria-label={exportPage.label}
      >
        重新导出
      </Link>
    );
  }
  if (operation === 'RETRY') {
    return (
      <BackgroundJobActionButton
        action={retryBackgroundJobAction}
        jobId={job.id}
        label="重试"
      />
    );
  }
  if (operation === 'CANCEL') {
    return (
      <BackgroundJobActionButton
        action={cancelBackgroundJobAction}
        jobId={job.id}
        label="取消"
      />
    );
  }
  return '—';
}

function JobStatus({ status }: { status: BackgroundJobStatus }) {
  const definition = BACKGROUND_JOB_STATUS_REGISTRY[status];
  return (
    <UiStatusBadge tone={definition.tone} dot={definition.dot}>
      {definition.label}
    </UiStatusBadge>
  );
}

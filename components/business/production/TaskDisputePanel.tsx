'use client';

import { createTaskDisputeAction } from '@/actions/task-disputes';
import type { TaskDisputeMutationResult } from '@/actions/task-disputes.types';
import type { WorkerTaskDisputeView } from '@/lib/production/task-dispute';
import { ProductionTaskDisputeStatus } from '@/generated/prisma/enums';
import { Button } from '@/components/ui/button';
import { formatDateTimeShanghai } from '@/lib/format/dates';
import { MetaList, reloginLink, toStatusError, useRecoverableActionState } from '@/components/ui-business';
import { TaskDisputeStatusBadge } from './TaskDisputeStatusBadge';
import { Textarea } from '@/components/ui/textarea';

export function TaskDisputePanel({
  taskId,
  disputes,
}: {
  taskId: string;
  disputes: WorkerTaskDisputeView[];
}) {
  const bound = createTaskDisputeAction.bind(null, taskId);
  const [state, action, pending] = useRecoverableActionState<
    TaskDisputeMutationResult,
    FormData
  >(bound, toStatusError);
  const hasPending = disputes.some(
    (dispute) => dispute.status === ProductionTaskDisputeStatus.PENDING,
  );

  const reasonError =
    state?.status === 'invalid' ? state.fieldErrors.reason?.[0] : null;

  return (
    <section className="space-y-4 rounded-xl border bg-card p-4 text-sm shadow-sm">
      <h2 className="font-semibold">任务 / 计件异议</h2>

      {hasPending ? (
        <p className="text-warning-foreground">
          该任务已有一条待处理异议，管理员处理后可再次发起。
        </p>
      ) : (
        <form action={action} onReset={(event) => { if (state?.status !== 'success') event.preventDefault(); }} aria-busy={pending} className="space-y-2">
          <label htmlFor="task-dispute-reason" className="font-medium">
            异议原因
          </label>
          <Textarea
            id="task-dispute-reason"
            name="reason"
            minLength={5}
            maxLength={1000}
            rows={4}
            required
            disabled={pending}
            aria-invalid={Boolean(reasonError)}
            aria-describedby={reasonError ? 'task-dispute-reason-error' : undefined}
            placeholder="请说明具体任务、期望数量/金额和依据"
            className="w-full"
          />
          {reasonError ? (
            <p id="task-dispute-reason-error" className="text-xs text-destructive">
              {reasonError}
            </p>
          ) : null}
          {state?.status === 'error' ? (
            <p role="alert" className="text-xs text-destructive">
              {state.message}{reloginLink(state.message)}
            </p>
          ) : null}
          {state?.status === 'success' ? (
            <p role="status" className="text-xs text-success-foreground">
              {state.message}
            </p>
          ) : null}
          <p className="text-muted-foreground">提交后不会自动修改报工数量或工资。</p>
          <Button type="submit" disabled={pending} className="min-h-11">
            {pending ? '正在提交…' : '提交异议'}
          </Button>
        </form>
      )}

      {disputes.length > 0 ? (
        <div className="border-t pt-4">
          <h3 className="font-medium">历史异议（{disputes.length}）</h3>
          <ol className="divide-y">
            {disputes.map((dispute) => (
              <li key={dispute.id} className="py-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <TaskDisputeStatusBadge status={dispute.status} />
                  <time className="text-xs text-muted-foreground">
                    {formatDateTimeShanghai(dispute.createdAt)}
                  </time>
                </div>
                <p className="worker-wrap-anywhere mt-2 whitespace-pre-wrap">
                  {dispute.reason}
                </p>
                {dispute.resolution ? (
                  <div className="mt-3">
                    <p className="font-medium">管理员回复</p>
                    <p className="worker-wrap-anywhere mt-1 whitespace-pre-wrap">
                      {dispute.resolution}
                    </p>
                    <p className="mt-1 text-xs text-muted-foreground">
                      <MetaList>{dispute.resolvedBy?.displayName ?? '管理员'}{formatDateTimeShanghai(dispute.resolvedAt)}</MetaList>
                    </p>
                  </div>
                ) : null}
              </li>
            ))}
          </ol>
        </div>
      ) : null}
    </section>
  );
}

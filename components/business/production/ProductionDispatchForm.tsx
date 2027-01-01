'use client';

import { useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { Button, buttonVariants } from '@/components/ui/button';
import { NativeSelect } from '@/components/ui/native-select';
import { Card, CardContent, CardHeader } from '@/components/ui/card';
import { ActionNotice, DisabledReason, PendingLink, reloginLink, toNotOk, useRecoverableActionState } from '@/components/ui-business';
import { publishProductionDispatchAction } from '@/actions/production-dispatch';
import { RULE_CENTER_HREFS } from '@/lib/navigation/rule-center';
import { ProductionTaskStyles } from './ProductionTaskStyles';

type OrderRow = {
  id: string; name: string; revision: number; version: number;
  tasks: Array<{
    key: string; label: string; quantity: string; workerId: string; locked: boolean;
    styles: Array<{ id: string; text: string }>;
    options: Array<{ id: string; name: string }>;
    missingWorker?: MissingWorker;
  }>;
};
type MissingWorker =
  | { kind: 'CRAFT_MACHINE_TYPES'; craftId: string; craftName: string }
  | { kind: 'WORKER'; machineNames: string };

function MissingWorkerNotice({ reason }: { reason: MissingWorker }) {
  const craft = reason.kind === 'CRAFT_MACHINE_TYPES';
  return (
    <ActionNotice tone="warning" className="sm:col-span-2"
      title={craft ? `工艺“${reason.craftName}”还没有选择生产机型` : `没有主机型为${reason.machineNames}的在职师傅`}
      description={craft ? '选好机型后，对应的在职师傅才会出现在这里。' : '请先在用户管理中添加师傅，或调整师傅的主机型。'}
      action={<Link href={craft ? `${RULE_CENTER_HREFS.crafts}/${reason.craftId}` : '/owner/accounts'}
        className={buttonVariants({ variant: 'outline', className: 'min-h-11' })}>
        {craft ? '补选生产机型' : '前往用户管理'}
      </Link>} />
  );
}

export function ProductionDispatchForm({ orders, actorId }: { orders: OrderRow[]; actorId: string }) {
  const [assignments, setAssignments] = useState(() => Object.fromEntries(orders.map(order => [order.id, Object.fromEntries(order.tasks.map(task => [task.key, task.workerId]))])));
  const [requestKey] = useState(() => globalThis.crypto.randomUUID());
  const [state, action, pending] = useRecoverableActionState(publishProductionDispatchAction, toNotOk);
  const [reviewing, setReviewing] = useState(false);
  const [draftNotice, setDraftNotice] = useState<{ title: string; description?: string } | null>(null);
  const [draftCleanupFailed, setDraftCleanupFailed] = useState(false);
  const submittedDraftKey = useRef<string | null>(null);
  const formRef = useRef<HTMLFormElement>(null);
  const reviewHeadingRef = useRef<HTMLHeadingElement>(null);
  const resultRef = useRef<HTMLElement>(null);
  const wasReviewing = useRef(false);
  const draftKey = `production-dispatch:${actorId}:${orders.map(order => `${order.id}:${order.version}:${order.revision}`).join(',')}`;
  useEffect(() => {
    // Revalidation can advance the props to a new revision before the receipt arrives.
    if (state?.ok && submittedDraftKey.current) {
      try {
        localStorage.removeItem(submittedDraftKey.current);
      } catch {
        // 排单已发布；本机存储失败只单独提示，不影响结果页。每次发布只记录一次外部存储的结果。
        // eslint-disable-next-line react-hooks/set-state-in-effect
        setDraftCleanupFailed(true);
      }
    }
    if (state?.ok) resultRef.current?.focus();
  }, [state]);
  useEffect(() => {
    if (reviewing) reviewHeadingRef.current?.focus();
    else if (wasReviewing.current) formRef.current?.querySelector<HTMLElement>('select:enabled, button:enabled')?.focus();
    wasReviewing.current = reviewing;
  }, [reviewing]);
  const complete = orders.every(order => order.tasks.length > 0 && order.tasks.every(task => assignments[order.id]?.[task.key]));

  function restoreDraft() {
    try {
      const draft: unknown = JSON.parse(localStorage.getItem(draftKey) ?? 'null');
      if (!draft || typeof draft !== 'object') {
        setDraftNotice({ title: '本机没有这批工单的草稿' });
        return;
      }
      const unavailable: string[] = [];
      setAssignments(Object.fromEntries(orders.map(order => {
        const row = (draft as Record<string, Record<string, unknown> | undefined>)[order.id];
        return [order.id, Object.fromEntries(order.tasks.map(task => {
          if (task.locked) return [task.key, task.workerId];
          const value = row?.[task.key];
          if (task.options.some(option => option.id === value)) return [task.key, value as string];
          if (value) unavailable.push(`${order.name}的${task.label}`);
          return [task.key, ''];
        }))];
      })));
      setDraftNotice(unavailable.length
        ? { title: `已恢复草稿，有 ${unavailable.length} 项任务原来选择的师傅已不能安排，请重新选择`, description: unavailable.join('、') }
        : { title: '已恢复草稿，请核对师傅' });
    } catch {
      setDraftNotice({ title: '草稿无法读取，请重新选择师傅' });
    }
  }

  if (state?.ok) {
    return (
      <section ref={resultRef} tabIndex={-1} aria-label="排单结果" className="min-w-0 space-y-4">
        <ActionNotice tone="success" title={state.message} />
        {draftCleanupFailed ? <ActionNotice tone="warning" title="本机草稿没有清除"
          description="这台设备的浏览器不能修改本机存储。排单已按上面的结果发布，不需要重新发布；以后在这里恢复草稿时，请以排单结果为准。" /> : null}
        <ul className="min-w-0 divide-y">
          {orders.map(order => (
            <li key={order.id} className="flex min-w-0 flex-wrap items-center justify-between gap-3 py-3">
              <span className="admin-wrap-anywhere min-w-0">{order.name}</span>
              <Link href={`/orders/${order.id}#detail-production-records`}
                aria-label={`${order.name}：查看排单结果`}
                className={buttonVariants({ variant: 'outline', className: 'min-h-11' })}>
                查看排单结果
              </Link>
            </li>
          ))}
        </ul>
        <Link href="/orders?queue=production" className={buttonVariants({ variant: 'outline', className: 'min-h-11' })}>
          返回工单列表
        </Link>
      </section>
    );
  }

  return (
    <form ref={formRef} action={action} aria-busy={pending} className="min-w-0 space-y-5"
      onSubmit={() => { submittedDraftKey.current = draftKey; }}
      // A failed action is still a resolved action: retain the controlled selection for retry.
      onReset={event => event.preventDefault()}>
      <input type="hidden" name="payload" value={JSON.stringify({ requestKey, orders: orders.map(order => ({ id: order.id, revision: order.revision, version: order.version, assignments: assignments[order.id] })) })} />
      {orders.map(order => (
        <fieldset key={order.id} disabled={pending || reviewing} className="min-w-0 space-y-3 rounded-xl border bg-card p-4">
          <legend className="admin-wrap-anywhere max-w-full px-1 font-semibold">{order.name}（v{order.version}）</legend>
          {order.tasks.map((task, index) => (
            <div key={task.key} className="grid min-w-0 items-center gap-2 sm:grid-cols-2">
              <div className="min-w-0 space-y-1">
                <label htmlFor={`${order.id}-${index}`} className="break-words">{task.label} · {task.quantity} 个</label>
                <ProductionTaskStyles id={`${order.id}-${index}-styles`} styles={task.styles} />
              </div>
              <NativeSelect id={`${order.id}-${index}`} disabled={task.locked} aria-describedby={`${order.id}-${index}-styles`}
                value={assignments[order.id]?.[task.key] ?? ''}
                onChange={event => setAssignments(current => ({ ...current, [order.id]: { ...current[order.id], [task.key]: event.target.value } }))}
                required>
                <option value="">选择生产师傅</option>
                {task.options.map(worker => <option key={worker.id} value={worker.id}>{worker.name}</option>)}
              </NativeSelect>
              {task.missingWorker && <MissingWorkerNotice reason={task.missingWorker} />}
            </div>
          ))}
        </fieldset>
      ))}
      {reviewing ? (
        <Card>
          <CardHeader><h2 ref={reviewHeadingRef} tabIndex={-1} className="font-semibold">发布排单</h2></CardHeader>
          <CardContent className="space-y-3">
            <p>所选师傅负责对应生产；新安排的工单同时生成打印任务。</p>
            <div className="flex flex-wrap gap-2">
              <Button type="submit" className="min-h-11" disabled={pending}>{pending ? '正在发布…' : '发布排单'}</Button>
              <Button type="button" variant="outline" className="min-h-11" disabled={pending} onClick={() => setReviewing(false)}>返回修改</Button>
            </div>
          </CardContent>
        </Card>
      ) : (
        <div className="flex flex-wrap gap-2">
          {!complete && !pending ? <DisabledReason cause="prerequisite" reason="每道工序都指派师傅后才能核对排单。">
            <Button type="button" className="min-h-11" disabled>核对排单</Button>
          </DisabledReason> : <Button type="button" className="min-h-11" disabled={pending} onClick={() => setReviewing(true)}>核对排单</Button>}
          <Button type="button" variant="outline" className="min-h-11" disabled={pending} onClick={() => {
            try {
              localStorage.setItem(draftKey, JSON.stringify(assignments));
              setDraftNotice({ title: '草稿已保存到本机' });
            } catch {
              setDraftNotice({ title: '草稿没有保存', description: '这台设备的浏览器不能写入本机存储，可能已关闭存储或空间已满。已选的师傅仍在页面上，可以直接核对排单并发布。' });
            }
          }}>保存草稿</Button>
          <Button type="button" variant="outline" className="min-h-11" disabled={pending} onClick={restoreDraft}>恢复草稿</Button>
        </div>
      )}
      {state?.message ? <ActionNotice tone="error" title={state.message} action={reloginLink(state.message)} /> : null}
      {draftNotice ? <ActionNotice tone={draftNotice.description ? 'warning' : 'info'} title={draftNotice.title} description={draftNotice.description && <span className="admin-wrap-anywhere">{draftNotice.description}</span>} /> : null}
      <PendingLink pending={pending} href="/orders?queue=production"
        className={buttonVariants({ variant: 'outline', className: 'min-h-11' })}>
        返回工单列表
      </PendingLink>
    </form>
  );
}

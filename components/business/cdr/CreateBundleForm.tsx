'use client';

import { useActionState, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { createBundleAction } from '@/actions/foreman-cdr';
import type { CreateBundleResult } from '@/actions/foreman-cdr.types';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { ActionNotice, DisabledReason, EmptyState, EnvNotice, LongTaskReceipt, PendingButton, TableScrollArea } from '@/components/ui-business';
import { formatDateTimeShanghai } from '@/lib/format/dates';

type EligibleOrder = {
  id: string;
  orderNo: string;
  customName: string | null;
  externalSalesName: string | null;
  submittedAt: string; // ISO（server 端 toISOString 后传过来）
  cdrCount: number;
};

// 客户名称/简称停用后（业主 2026-09-27）按“工单名称 · 外部销售”指认候选工单；
// 工单号已单列，名称缺失时不重复工单号，外部销售缺失时与打印单同一提示。
function orderIdentityLabel(order: EligibleOrder): string {
  return `${order.customName?.trim() || '未命名工单'} · ${order.externalSalesName ?? '外部销售未填'}`;
}

export function CreateBundleForm({
  from,
  to,
  eligible,
}: {
  from: string;
  to: string;
  eligible: readonly EligibleOrder[];
}) {
  const router = useRouter();
  const [state, formAction, isPending] = useActionState<
    CreateBundleResult | null,
    FormData
  >(createBundleAction, null);

  // 初始全选；日期窗口变化由页面用 key 重挂表单。生成后候选工单会刷新，
  // 勾选、数量和提交内容都只取仍在候选中的已选工单；同时记下工单号，
  // 用于提示哪些已选工单离开了候选。
  const [checkedOrderNos, setCheckedOrderNos] = useState<ReadonlyMap<string, string>>(
    () => new Map(eligible.map((order) => [order.id, order.orderNo])),
  );
  const eligibleIds = new Set(eligible.map((order) => order.id));
  const removedOrderNos = [...checkedOrderNos].filter(([id]) => !eligibleIds.has(id)).map(([, orderNo]) => orderNo);
  const selectedOrders = eligible.filter((order) => checkedOrderNos.has(order.id));
  const allSelected = eligible.length > 0 && selectedOrders.length === eligible.length;
  const someSelected = selectedOrders.length > 0 && !allSelected;
  const totalCdr = selectedOrders.reduce((total, order) => total + order.cdrCount, 0);

  function toggleAll() {
    setCheckedOrderNos(new Map(allSelected ? [] : eligible.map((order) => [order.id, order.orderNo])));
  }
  function toggleOne(order: EligibleOrder) {
    const next = new Map(checkedOrderNos);
    if (!next.delete(order.id)) next.set(order.id, order.orderNo);
    setCheckedOrderNos(next);
  }
  function dismissRemoved() {
    setCheckedOrderNos(new Map(selectedOrders.map((order) => [order.id, order.orderNo])));
  }

  return (
    <form
      id="cdr-bundle-form"
      action={formAction}
      // 提交后保留勾选；React 的自动重置会让复选框回到初始全选，下一次点击因此无效。
      onReset={(event) => event.preventDefault()}
      aria-busy={isPending}
      className="rounded-xl border bg-card p-4 shadow-sm space-y-4"
    >
      <input type="hidden" name="from" value={from} />
      <input type="hidden" name="to" value={to} />
      {selectedOrders.map((order) => (
        <input key={order.id} type="hidden" name="orderIds" value={order.id} />
      ))}

      <div className="flex items-center justify-between">
        <h2 className="text-base font-semibold">
          候选工单（{from === to ? from : `${from} → ${to}`}）
        </h2>
        <div className="text-xs text-muted-foreground">
          已选 {selectedOrders.length} 单 · 共 {totalCdr} 个 CDR 文件
        </div>
      </div>

      {removedOrderNos.length > 0 ? (
        <ActionNotice
          tone="warning"
          title={`${removedOrderNos.length} 个已选工单已不在候选中：${removedOrderNos.slice(0, 10).join('、')}${removedOrderNos.length > 10 ? ' 等' : ''}`}
          description="这些工单可能已没有 CDR 文件或提交日期有变化，不会进入下载包。请核对当前勾选后再生成。"
          action={
            <Button type="button" variant="outline" disabled={isPending} onClick={dismissRemoved}>
              知道了
            </Button>
          }
        />
      ) : null}

      {eligible.length === 0 ? (
        <EmptyState
          kind="no-result"
          noun="含 CDR 文件的工单"
          onClear={
            <Button
              render={<Link href="#cdr-filter" prefetch={false} />}
              nativeButton={false}
              variant="outline"
            >
              调整日期范围
            </Button>
          }
          className="py-6"
        />
      ) : (
        <TableScrollArea label="CDR 打包工单选择" className="rounded-md border">
          <table className="w-full text-sm">
            <thead className="border-b bg-muted/40 text-xs text-muted-foreground">
              <tr>
                <th className="px-3 py-2 text-left">
                  <Checkbox
                    // toggleAll 的语义是全选/全清，不是反选。
                    aria-label="全选 / 全不选"
                    // Base UI 同时会把部分选中暴露为 aria-checked="mixed"
                    // 并由共享 Indicator 画横线，语义与视觉保持一致。
                    indeterminate={someSelected}
                    checked={allSelected}
                    disabled={isPending}
                    onCheckedChange={toggleAll}
                  />
                </th>
                <th className="px-3 py-2 text-left">工单号</th>
                <th className="px-3 py-2 text-left">工单名称 · 外部销售</th>
                <th className="px-3 py-2 text-right">CDR 数</th>
                <th className="px-3 py-2 text-left">提交时间</th>
                <th className="px-3 py-2"></th>
              </tr>
            </thead>
            <tbody className="divide-y">
              {eligible.map((o) => (
                <tr key={o.id}>
                  <td className="px-3 py-2">
                    <Checkbox
                      aria-label={`选择工单 ${o.orderNo}`}
                      checked={checkedOrderNos.has(o.id)}
                      disabled={isPending}
                      onCheckedChange={() => toggleOne(o)}
                    />
                  </td>
                  <td className="px-3 py-2 font-sans tabular-nums text-xs">
                    {o.orderNo}
                  </td>
                  <td className="px-3 py-2">{orderIdentityLabel(o)}</td>
                  <td className="px-3 py-2 text-right font-sans tabular-nums">{o.cdrCount}</td>
                  <td className="px-3 py-2 text-xs text-muted-foreground">
                    {formatDateTimeShanghai(new Date(o.submittedAt))}
                  </td>
                  <td className="px-3 py-2 text-right">
                    <Link
                      href={`/orders/${o.id}`}
                      className="text-xs underline-offset-2 hover:underline"
                    >
                      查看 →
                    </Link>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </TableScrollArea>
      )}

      <div className="flex flex-wrap items-start justify-between gap-3">
        {selectedOrders.length === 0 ? (
          <DisabledReason cause="status" reason="先勾选至少一个工单">
            <PendingButton pending={isPending} disabled pendingLabel="正在生成…">
              生成下载包
            </PendingButton>
          </DisabledReason>
        ) : (
          <PendingButton pending={isPending} pendingLabel="正在生成…">
            生成下载包
          </PendingButton>
        )}
        {state?.status === 'error' ? (
          <p role="alert" className="text-sm text-destructive">{state.message}</p>
        ) : null}
        {state?.status === 'invalid' ? (
          <p role="alert" className="text-sm text-destructive">
            {Object.values(state.fieldErrors).flat()[0] ?? '表单校验失败'}
          </p>
        ) : null}
      </div>

      {state?.status === 'success' ? (
        <div className="space-y-3">
          <LongTaskReceipt
            taskId={state.bundleId}
            status="ready"
            title={`已生成 ${state.fileCount} 个 CDR 文件的下载包`}
            description="可以离开页面；之后仍可从下方“最近生成的下载包”取回。"
            expiresAt={state.expiresAt}
            action={
              <div className="min-w-0 space-y-2 text-sm">
                <p className="break-all font-mono text-xs">
                  <a
                    href={state.downloadUrl}
                    className="underline underline-offset-2"
                    rel="noreferrer"
                  >
                    {state.downloadUrl}
                  </a>
                </p>
                <Button
                  render={<a href={state.downloadUrl} rel="noreferrer" />}
                  nativeButton={false}
                  variant="outline"
                >
                  打开下载链接
                </Button>
              </div>
            }
          />
          {state.isMock ? (
            <EnvNotice>
              文件存储尚未启用，当前下载地址不可用。
            </EnvNotice>
          ) : null}
        </div>
      ) : null}

      {state?.status === 'queued' ? (
        <LongTaskReceipt
          taskId={state.jobId}
          status="accepted"
          title={`已受理：正在生成 ${state.fileCount} 个 CDR 文件`}
          description="可以离开页面；完成后会出现在下方“最近生成的下载包”。"
          action={
            <Button type="button" variant="outline" onClick={() => router.refresh()}>
              刷新进度
            </Button>
          }
        />
      ) : null}
    </form>
  );
}

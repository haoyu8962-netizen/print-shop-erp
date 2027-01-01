'use client';

import { useId } from 'react';
import { LoaderCircle } from 'lucide-react';
import { cancelOrderAction } from '@/actions/order';
import type { OrderMutationResult } from '@/actions/order.types';
import { Button } from '@/components/ui/button';
import {
  ActionNotice,
  ConfirmActionController,
  ConfirmActionDialog,
  FormErrorSummary,
  type FormErrorSummaryItem,
  useRecoverableActionState,
  toStatusError,
  reloginLink,
  failureTitle,
  useKeptReason,
} from '@/components/ui-business';
import { cn } from '@/lib/utils';

export type CancelOrderImpact = {
  label: string;
  value: string;
};

/** 对话框只展示订单详情页已查到的真实影响，不在客户端补数。 */
export function cancelOrderImpactItems(
  impact: readonly CancelOrderImpact[],
): string[] {
  return impact.map((row) => `${row.label}：${row.value}`);
}

type CancelAction = (prev: OrderMutationResult | null, formData: FormData) => Promise<OrderMutationResult>;

const COPY = {
  order: { trigger: '取消工单', pending: '正在取消…', keep: '保留工单', placeholder: '例如：客户书面确认取消订单',
    title: (orderNo?: string) => (orderNo ? `取消工单 ${orderNo}？` : '取消这张工单？'), failed: '工单未取消', done: '工单已取消',
    doneDescription: '取消原因和操作人已记录。', blocked: '暂不能确认取消' },
  // 业主 2026-12-04 规则 3：免费重做单发货前直接取消，已产提成保留。
  rework: { trigger: '取消重做单', pending: '正在取消…', keep: '保留重做单', placeholder: '例如：客户撤回重做要求',
    title: (orderNo?: string) => (orderNo ? `取消重做单 ${orderNo}？` : '取消这张重做单？'), failed: '重做单未取消', done: '重做单已取消',
    doneDescription: '已按 0 元结算关闭，已产生的提成保留；纸质工单请人工收回。', blocked: '暂不能取消重做单' },
} as const;

export function CancelOrderForm({
  orderId,
  orderNo,
  impact = [],
  compact = false,
  expectedEditVersion,
  action,
  variant = 'order',
  hiddenFields,
  blockedReason = null,
}: {
  orderId: string;
  orderNo?: string;
  impact?: CancelOrderImpact[];
  compact?: boolean;
  expectedEditVersion?: number;
  /** Server Action reference; defaults to the ordinary cancellation. */
  action?: CancelAction;
  variant?: keyof typeof COPY;
  hiddenFields?: Record<string, string | number>;
  blockedReason?: string | null;
}) {
  const copy = COPY[variant];
  const bound = action ?? cancelOrderAction.bind(null, orderId);
  const [state, formAction, pending] = useRecoverableActionState<
    OrderMutationResult,
    FormData
  >(bound, toStatusError);
  const keptReason = useKeptReason(state);
  const id = useId();
  const formId = `${id}-cancel-form`;
  const triggerId = `${id}-cancel-trigger`;
  const impactItems = cancelOrderImpactItems(impact);
  const fieldErrors = state?.status === 'invalid' ? state.fieldErrors : {};
  const errorSummary: FormErrorSummaryItem[] = Object.entries(fieldErrors).flatMap(
    ([field, messages]) =>
      messages.map((message) => ({
        // reason 在对话框内由 ConfirmActionDialog 生成稳定 id。对话框
        // 关闭后错误摘要先把焦点还给触发器，用户可立即重新打开修正。
        fieldId: triggerId,
        label: field === 'reason' ? '取消原因' : field,
        message,
      })),
  );
  const feedbackVisible = !pending && state !== null;

  return (
    <div
      data-risk-level="L3"
      className={cn('min-w-0', compact && 'max-sm:w-full')}
    >
      <form
        id={formId}
        action={formAction}
        aria-busy={pending}
        noValidate
      >{expectedEditVersion !== undefined ? <input type="hidden" name="expectedEditVersion" value={expectedEditVersion} /> : null}
        {hiddenFields ? Object.entries(hiddenFields).map(([name, value]) => <input key={name} type="hidden" name={name} value={value} />) : null}</form>

      <ConfirmActionController level="L3"
        formId={formId}
        disabled={pending || impactItems.length === 0 || Boolean(blockedReason)}
        trigger={
          <Button
            id={triggerId}
            type="button"
            size={compact ? 'sm' : 'default'}
            variant="destructive"
            aria-busy={pending}
            className={cn(compact && 'max-sm:w-full')}
          >
            {pending ? (
              <LoaderCircle aria-hidden className="size-4 animate-spin" />
            ) : null}
            {pending ? copy.pending : copy.trigger}
          </Button>
        }
        cancelLabel={copy.keep}
        reasonLabel="取消原因"
        {...keptReason}
        reasonPlaceholder={copy.placeholder}>
        <ConfirmActionDialog action={copy.title(orderNo)} changes={[]} consequences={impactItems} confirmText={copy.trigger} danger />
      </ConfirmActionController>

      {blockedReason ? (
        <ActionNotice
          tone="warning"
          title={copy.blocked}
          description={blockedReason}
          className="mt-2 max-w-sm"
        />
      ) : null}

      {impactItems.length === 0 ? (
        <ActionNotice
          tone="warning"
          title={copy.blocked}
          description="暂时无法确认取消影响，请刷新工单详情后重试。"
          className="mt-2 max-w-sm"
        />
      ) : null}

      {feedbackVisible && state?.status === 'invalid' ? (
        <FormErrorSummary errors={errorSummary} className="mt-2 max-w-sm" />
      ) : null}

      {feedbackVisible && state?.status === 'error' ? (
        <ActionNotice
          tone="error"
          title={failureTitle(copy.failed, state.message)}
          description={state.message}
          action={reloginLink(state.message)}
          className="mt-2 max-w-sm"
        />
      ) : null}

      {feedbackVisible && state?.status === 'success' ? (
        <ActionNotice
          tone="success"
          title={copy.done}
          description={copy.doneDescription}
          className="mt-2 max-w-sm"
        />
      ) : null}
    </div>
  );
}

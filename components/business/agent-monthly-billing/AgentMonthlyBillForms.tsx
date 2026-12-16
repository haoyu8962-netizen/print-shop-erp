'use client';

import { useActionState, useState } from 'react';
import {
  generateAgentMonthlyBillsAction,
} from '@/actions/agent-monthly-bill';
import type { AgentMonthlyBillActionResult } from '@/actions/agent-monthly-bill.types';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { formatMoney } from '@/lib/dashboard/format';

type BillFormAction = (
  previous: AgentMonthlyBillActionResult | null,
  formData: FormData,
) => Promise<AgentMonthlyBillActionResult>;

function Feedback({ state }: { state: AgentMonthlyBillActionResult | null }) {
  if (!state) return null;
  if (state.status === 'success') {
    return <p role="status" className="text-xs text-success-foreground">{state.message}</p>;
  }
  if (state.status === 'error') {
    return <p role="alert" className="text-xs text-destructive">{state.message}</p>;
  }
  const messages = Object.values(state.fieldErrors).flat();
  return <p role="alert" className="text-xs text-destructive">{messages[0] ?? '请检查输入'}</p>;
}

export function GenerateAgentMonthlyBillsForm({
  defaultPeriod,
}: {
  defaultPeriod: string;
}) {
  const [state, action, pending] = useActionState<
    AgentMonthlyBillActionResult | null,
    FormData
  >(generateAgentMonthlyBillsAction, null);
  return (
    <form
      action={action}
      aria-busy={pending}
      className="flex flex-wrap items-end gap-3"
    >
      <div className="space-y-1">
        <label htmlFor="agent-bill-period" className="text-xs text-muted-foreground">
          结算发生月
        </label>
        <Input
          id="agent-bill-period"
          name="period"
          type="month"
          defaultValue={defaultPeriod}
          required
        />
      </div>
      <Button type="submit" disabled={pending}>
        {pending ? '正在生成…' : '生成或更新草稿'}
      </Button>
      <Feedback state={state} />
    </form>
  );
}

export function ConfirmAgentMonthlyBillForm({
  submitAction,
  initialIdempotencyKey,
}: {
  submitAction: BillFormAction;
  initialIdempotencyKey: string;
}) {
  // 接收 Server Component 已绑定的 action，保持 useActionState 原生回传时参数 Promise 稳定。
  const [state, action, pending] = useActionState<
    AgentMonthlyBillActionResult | null,
    FormData
  >(submitAction, null);
  return (
    <form action={action} aria-busy={pending} className="space-y-2">
      <input type="hidden" name="idempotencyKey" value={initialIdempotencyKey} />
      <Button type="submit" disabled={pending}>
        {pending ? '正在确认…' : '确认账单'}
      </Button>
      <p className="text-xs text-muted-foreground">
        确认后账单不可修改。
      </p>
      <Feedback state={state} />
    </form>
  );
}

export function MarkAgentMonthlyBillPaidForm({
  submitAction,
  lockedAmount,
  initialIdempotencyKey,
}: {
  submitAction: BillFormAction;
  lockedAmount: string;
  initialIdempotencyKey: string;
}) {
  const [state, action, pending] = useActionState<
    AgentMonthlyBillActionResult | null,
    FormData
  >(submitAction, null);
  return (
    <form action={action} aria-busy={pending} className="space-y-3">
      <input type="hidden" name="idempotencyKey" value={initialIdempotencyKey} />
      <p className="text-sm">
        本次收款金额：
        <strong className="font-sans tabular-nums">{formatMoney(lockedAmount)}</strong>
      </p>
      <div className="grid gap-3 sm:grid-cols-2">
        <div className="space-y-1">
          <label htmlFor="agent-bill-payment-method" className="text-xs text-muted-foreground">
            收款方式
          </label>
          <Input id="agent-bill-payment-method" name="paymentMethod" maxLength={100} />
        </div>
        <div className="space-y-1">
          <label htmlFor="agent-bill-reference" className="text-xs text-muted-foreground">
            流水号
          </label>
          <Input id="agent-bill-reference" name="referenceNo" maxLength={100} />
        </div>
      </div>
      <Button type="submit" disabled={pending}>
        {pending ? '正在记录…' : '标记已收'}
      </Button>
      <Feedback state={state} />
    </form>
  );
}

/** 已保存但尚未计入后续账单的抵扣或补收。 */
type UnfinishedCreditNotice = { creditId: string; summary: string; reason: string };

function UnfinishedCreditForm({
  credits,
  action,
  pending,
  state,
}: {
  credits: readonly UnfinishedCreditNotice[];
  action: (formData: FormData) => void;
  pending: boolean;
  state: AgentMonthlyBillActionResult | null;
}) {
  return (
    <form
      action={action}
      aria-busy={pending}
      aria-labelledby="unfinished-credit-title"
      className="mt-3 space-y-3 rounded-lg border border-warning/40 bg-warning/10 p-3"
    >
      {/* 一次计入会重新分摊该销售的全部调整，多笔待计入时只需提交一次。 */}
      <input type="hidden" name="creditId" value={credits[0]!.creditId} />
      <h2 id="unfinished-credit-title" className="font-semibold">已保存，尚未计入后续账单</h2>
      <ul className="space-y-2 text-sm">
        {credits.map((credit) => (
          <li key={credit.creditId}>
            <p className="tabular-nums">{credit.summary}</p>
            <p className="break-words text-muted-foreground">{credit.reason}</p>
          </li>
        ))}
      </ul>
      <Button type="submit" disabled={pending}>
        {pending ? '正在计入…' : '计入后续账单'}
      </Button>
      <Feedback state={state} />
    </form>
  );
}

export function CreateAgentMonthlyBillCreditForm({
  submitAction,
  resumeAction,
  unfinishedCredits,
  sourceItemId,
  sourceAmount,
  initialIdempotencyKey,
  initialDirection = 'CREDIT',
}: {
  submitAction: BillFormAction;
  resumeAction: BillFormAction;
  /** 非空时先完成计入，不提供录入，避免把同一笔重复录一次。 */
  unfinishedCredits: readonly UnfinishedCreditNotice[];
  sourceItemId: string;
  sourceAmount: string;
  initialIdempotencyKey: string;
  initialDirection?: 'CREDIT' | 'SURCHARGE';
}) {
  const [state, action, pending] = useActionState<
    AgentMonthlyBillActionResult | null,
    FormData
  >(submitAction, null);
  const [resumeState, resume, resuming] = useActionState<
    AgentMonthlyBillActionResult | null,
    FormData
  >(resumeAction, null);
  // 多收款通过抵扣冲减应收，少收款通过补收追加应收。
  const [direction, setDirection] = useState<'CREDIT' | 'SURCHARGE'>(initialDirection);
  const [amount, setAmount] = useState('');
  const [reason, setReason] = useState('');
  // 记录保存后恢复本页默认类型并清空；未保存时保留全部输入。
  const [handledState, setHandledState] = useState(state);
  const [handledResumeState, setHandledResumeState] = useState(resumeState);
  const [feedback, setFeedback] = useState(state ?? resumeState);
  if (state !== handledState) {
    setHandledState(state);
    setFeedback(state);
    if (state?.status === 'success' || (state?.status === 'error' && state.adjustmentSaved)) {
      setDirection(initialDirection);
      setAmount('');
      setReason('');
    }
  }
  if (resumeState !== handledResumeState) {
    setHandledResumeState(resumeState);
    setFeedback(resumeState);
  }
  if (unfinishedCredits.length > 0) {
    return <UnfinishedCreditForm credits={unfinishedCredits} action={resume} pending={resuming} state={feedback} />;
  }
  // 提交返回后、页面刷新前已由其他操作完成计入时，不再要求重试。
  const entryFeedback: AgentMonthlyBillActionResult | null =
    feedback?.status === 'error' && feedback.adjustmentSaved
      ? { status: 'success', message: '上一笔已保存，无需重新录入' }
      : feedback;
  const kind = direction === 'SURCHARGE' ? '补收' : '抵扣';
  return (
    <form
      action={action}
      // 提交结束时浏览器重置会单独改动类型选项，使其与按钮文案和实际提交方向不一致。
      onReset={(event) => event.preventDefault()}
      aria-busy={pending}
      className="mt-3 grid items-end gap-2 rounded-lg bg-muted/40 p-3 sm:grid-cols-[9rem_1fr_auto]"
    >
      <input type="hidden" name="idempotencyKey" value={initialIdempotencyKey} />
      <input type="hidden" name="sourceItemId" value={sourceItemId} />
      <fieldset className="sm:col-span-3">
        <legend className="text-xs text-muted-foreground">类型</legend>
        <div className="flex flex-wrap gap-x-4">
          {([
            ['CREDIT', '抵扣（多收了，冲减应收）'],
            ['SURCHARGE', '补收（少收了，追加应收）'],
          ] as const).map(([value, label]) => (
            <label key={value} className="relative flex min-h-11 items-center gap-2 text-sm">
              <input
                type="radio"
                name="direction"
                value={value}
                checked={direction === value}
                onChange={() => setDirection(value)}
                className="peer absolute inset-0 size-full cursor-pointer opacity-0"
              />
              <span
                aria-hidden="true"
                className="size-4 rounded-full border border-foreground peer-checked:bg-foreground peer-focus-visible:ring-2 peer-focus-visible:ring-ring peer-focus-visible:ring-offset-2"
              />
              {label}
            </label>
          ))}
        </div>
      </fieldset>
      <div className="space-y-1">
        <label htmlFor={`credit-amount-${sourceItemId}`} className="text-xs text-muted-foreground">
          {direction === 'SURCHARGE' ? '补收金额' : `抵扣金额（剩余上限 ${formatMoney(sourceAmount)}）`}
        </label>
        <Input
          id={`credit-amount-${sourceItemId}`}
          name="amount"
          inputMode="decimal"
          placeholder="0.00"
          value={amount}
          onChange={(event) => setAmount(event.target.value)}
          required
        />
      </div>
      <div className="space-y-1">
        <label htmlFor={`credit-reason-${sourceItemId}`} className="text-xs text-muted-foreground">
          原因
        </label>
        <Input
          id={`credit-reason-${sourceItemId}`}
          name="reason"
          maxLength={500}
          value={reason}
          onChange={(event) => setReason(event.target.value)}
          required
        />
      </div>
      <Button type="submit" variant="outline" disabled={pending} className="self-end">
        {pending ? '正在记录…' : `录入${kind}`}
      </Button>
      <div className="sm:col-span-3">
        <Feedback state={entryFeedback} />
      </div>
    </form>
  );
}

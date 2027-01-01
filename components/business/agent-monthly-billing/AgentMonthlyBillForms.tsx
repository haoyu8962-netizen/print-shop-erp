'use client';

import { useState } from 'react';
import {
  generateAgentMonthlyBillsAction,
} from '@/actions/agent-monthly-bill';
import type { AgentMonthlyBillActionResult, AgentMonthlyBillCreditEntry } from '@/actions/agent-monthly-bill.types';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { reloginLink, toStatusError, useRecoverableActionState } from '@/components/ui-business';
import { formatMoney } from '@/lib/dashboard/format';

type BillFormAction = (
  previous: AgentMonthlyBillActionResult | null,
  formData: FormData,
) => Promise<AgentMonthlyBillActionResult>;

function Feedback({ state }: { state: AgentMonthlyBillActionResult | null }) {
  if (!state) return null;
  if (state.status === 'success') {
    return <p role="status" className="text-xs text-success-foreground">{state.message.replaceAll('¥ ', '¥\u00a0')}</p>;
  }
  if (state.status === 'error') {
    return <p role="alert" className="text-xs text-destructive">{state.message}{reloginLink(state.message)}</p>;
  }
  const messages = Object.values(state.fieldErrors).flat();
  return <p role="alert" className="text-xs text-destructive">{messages[0] ?? '请检查输入'}</p>;
}

export function GenerateAgentMonthlyBillsForm({
  defaultPeriod,
}: {
  defaultPeriod: string;
}) {
  const [state, action, pending] = useRecoverableActionState<
    AgentMonthlyBillActionResult,
    FormData
  >(generateAgentMonthlyBillsAction, toStatusError);
  return (
    <form
      action={action}
      // 保留所选月份，重试时不会改为生成默认月份的账单。
      onReset={(event) => event.preventDefault()}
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
  reviewToken,
}: {
  submitAction: BillFormAction;
  initialIdempotencyKey: string;
  /** 本页所示账单内容的标识；提交时内容已变化则不确认。 */
  reviewToken: string | null;
}) {
  // 接收 Server Component 已绑定的 action，保持 useActionState 原生回传时参数 Promise 稳定。
  const [state, action, pending] = useRecoverableActionState<
    AgentMonthlyBillActionResult,
    FormData
  >(submitAction, toStatusError);
  // 另一窗口已确认时移除提交入口，保留本次提交的核对提示。
  if (!reviewToken) return state?.status === 'error' ? <Feedback state={state} /> : null;
  return (
    <form action={action} aria-busy={pending} className="space-y-2">
      <input type="hidden" name="idempotencyKey" value={initialIdempotencyKey} />
      <input type="hidden" name="reviewToken" value={reviewToken} />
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
  const [state, action, pending] = useRecoverableActionState<
    AgentMonthlyBillActionResult,
    FormData
  >(submitAction, toStatusError);
  return (
    <form
      action={action}
      // 未保存时保留填写的方式和流水号，便于与已登记的收款核对；保存后表单随页面更新移除。
      onReset={(event) => event.preventDefault()}
      aria-busy={pending}
      className="space-y-3"
    >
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
      className="mt-3 space-y-3"
    >
      {/* 一次计入会重新分摊该销售的全部调整，多笔待计入时只需提交一次。 */}
      <input type="hidden" name="creditId" value={credits[0]!.creditId} />
      <h2 id="unfinished-credit-title" className="font-semibold text-warning-foreground">已保存，尚未计入后续账单</h2>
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

/** 文案由所在表单当前选中的类型决定，脚本未就绪时也与选项和提交方向一致。 */
function DirectionText({ credit, surcharge }: { credit: string; surcharge: string }) {
  return (
    <>
      <span className="group-has-[[value=SURCHARGE]:checked]/entry:hidden">{credit}</span>
      <span className="hidden group-has-[[value=SURCHARGE]:checked]/entry:inline">{surcharge}</span>
    </>
  );
}

/** 脚本未就绪时提交会重新载入页面，未保存的输入由提交结果带回。 */
function submittedEntry(state: AgentMonthlyBillActionResult | null): AgentMonthlyBillCreditEntry | undefined {
  return state?.status === 'invalid' || state?.status === 'error' ? state.entry : undefined;
}

export function CreateAgentMonthlyBillCreditForm({
  submitAction,
  resumeAction,
  unfinishedCredits,
  sourceItemId,
  sourceAmount,
  initialIdempotencyKey,
  canCredit,
}: {
  submitAction: BillFormAction;
  resumeAction: BillFormAction;
  /** 非空时先完成计入，不提供录入，避免把同一笔重复录一次。 */
  unfinishedCredits: readonly UnfinishedCreditNotice[];
  sourceItemId: string;
  sourceAmount: string;
  initialIdempotencyKey: string;
  canCredit: boolean;
}) {
  const [state, action, pending] = useRecoverableActionState<
    AgentMonthlyBillActionResult,
    FormData
  >(submitAction, toStatusError);
  const [resumeState, resume, resuming] = useRecoverableActionState<
    AgentMonthlyBillActionResult,
    FormData
  >(resumeAction, toStatusError);
  const initialDirection = canCredit ? 'CREDIT' : 'SURCHARGE';
  // 类型、金额和原因以页面控件为准，脚本就绪前填写的内容不会被覆盖。
  // 保存后恢复默认类型。提交失败时从本次提交结果恢复输入，避免表单重置后金额和原因丢失。
  const [entry, setEntry] = useState<{ key: number } & AgentMonthlyBillCreditEntry>(() => ({
    key: 0,
    ...(submittedEntry(state) ?? { direction: initialDirection, amount: '', reason: '' }),
  }));
  const [handledState, setHandledState] = useState(state);
  const [handledResumeState, setHandledResumeState] = useState(resumeState);
  const [feedback, setFeedback] = useState(state ?? resumeState);
  if (state !== handledState) {
    setHandledState(state);
    setFeedback(state);
    const attempted = submittedEntry(state);
    if (state?.status === 'success' || (state?.status === 'error' && state.adjustmentSaved)) {
      setEntry({ key: entry.key + 1, direction: initialDirection, amount: '', reason: '' });
    } else if (attempted) {
      setEntry({ key: entry.key + 1, ...attempted });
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
  return (
    <form
      action={action}
      // 提交结束时浏览器重置会清空未保存的输入。
      onReset={(event) => event.preventDefault()}
      aria-busy={pending}
      className="group/entry mt-3 grid items-end gap-3 sm:grid-cols-[9rem_1fr_auto]"
    >
      <input type="hidden" name="idempotencyKey" value={initialIdempotencyKey} />
      <input type="hidden" name="sourceItemId" value={sourceItemId} />
      <fieldset key={`direction-${entry.key}-${canCredit}`} className="sm:col-span-3">
        <legend className="text-xs text-muted-foreground">类型</legend>
        <div className="flex flex-wrap gap-x-4">
          {([
            ['CREDIT', '抵扣（多收了，冲减应收）'],
            ['SURCHARGE', '补收（少收了，追加应收）'],
          ] as const).map(([value, label]) => (
            <label key={value} className="relative flex min-h-11 items-center gap-2 text-sm has-[:disabled]:text-muted-foreground">
              <input
                type="radio"
                name="direction"
                value={value}
                disabled={value === 'CREDIT' && !canCredit}
                defaultChecked={entry.direction === value && (value !== 'CREDIT' || canCredit)}
                required
                className="peer absolute inset-0 size-full cursor-pointer opacity-0 disabled:cursor-not-allowed"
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
          <DirectionText credit={`抵扣金额（剩余上限 ${formatMoney(sourceAmount)}）`} surcharge="补收金额" />
        </label>
        <Input
          key={entry.key}
          id={`credit-amount-${sourceItemId}`}
          name="amount"
          inputMode="decimal"
          placeholder="0.00"
          defaultValue={entry.amount}
          required
        />
      </div>
      <div className="space-y-1">
        <label htmlFor={`credit-reason-${sourceItemId}`} className="text-xs text-muted-foreground">
          原因
        </label>
        <Input
          key={entry.key}
          id={`credit-reason-${sourceItemId}`}
          name="reason"
          maxLength={500}
          defaultValue={entry.reason}
          required
        />
      </div>
      <Button type="submit" variant="outline" disabled={pending} className="self-end">
        {pending ? '正在记录…' : <DirectionText credit="录入抵扣" surcharge="录入补收" />}
      </Button>
      <div className="sm:col-span-3">
        <Feedback state={entryFeedback} />
      </div>
    </form>
  );
}

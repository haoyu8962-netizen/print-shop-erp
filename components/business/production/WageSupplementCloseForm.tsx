'use client';

import { useId, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { ConfirmActionController, ConfirmActionDialog, useRecoverableActionState, toNotOk, reloginLink } from '@/components/ui-business';
import { closeProductionWageSupplementAction } from '@/actions/production-dispatch';
import { formatMoney, formatMoneyDelta } from '@/lib/dashboard/format';
import { formatYmd } from '@/lib/format/dates';

/**
 * 业主 2026-12-04 规则 4：线下补付后据证关闭提成待补发。
 * 数据库只允许 DUE → DISMISSED 一次且不可撤销，提交前须在确认层核对后果（ui-规范 §5.3）。
 */
export function WageSupplementCloseForm({ supplementId, revision, workerName, workDate, commissionAmount, expectedAmount }: {
  supplementId: string; revision: number; workerName: string; workDate: string; commissionAmount: string; expectedAmount: string | null;
}) {
  const [state, action, pending] = useRecoverableActionState(closeProductionWageSupplementAction, toNotOk);
  // 受控输入：提交失败后核对依据保留，可直接重试。
  const [reason, setReason] = useState('');
  const [confirming, setConfirming] = useState(false);
  const formRef = useRef<HTMLFormElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const formId = useId();
  const id = `${supplementId}-close-reason`;
  const disabled = pending || !!state?.ok;
  const openConfirmation = () => { if (formRef.current?.reportValidity()) setConfirming(true); };
  // 只有确认层里的「确认关闭待补工资」能提交；回车隐式提交（没有 submitter）改为打开确认层。
  return <form id={formId} ref={formRef} action={action} onReset={(event) => event.preventDefault()} aria-busy={pending} className="space-y-3"
    onSubmit={event => { if (!(event.nativeEvent as SubmitEvent).submitter) { event.preventDefault(); if (!disabled) openConfirmation(); } }}>
    <input type="hidden" name="supplementId" value={supplementId} /><input type="hidden" name="revision" value={revision} />
    <p className="text-sm">仅在已线下补付、或有证据证明无需补发时关闭；补发记录和原结算继续保留。</p>
    <label className="block space-y-1" htmlFor={id}><span>核对依据</span><Input id={id} name="reason" maxLength={500} required className="min-h-11" value={reason} disabled={disabled} onChange={event => setReason(event.target.value)} /></label>
    <Button ref={triggerRef} type="button" variant="outline" className="min-h-11" disabled={disabled}
      onClick={openConfirmation}>{pending ? '正在保存…' : '据证关闭待补工资'}</Button>
    <ConfirmActionController level="L2" formId={formId} disabled={disabled} open={confirming} onOpenChange={setConfirming} focusReturnRef={triggerRef}>
      <ConfirmActionDialog action="关闭待补工资"
        changes={[{ label: `${workerName}（${formatYmd(workDate)}）`, old: '待补发', new: '已关闭' }]}
        consequences={[
          `本条提成 ${formatMoneyDelta(commissionAmount)}，抵扣保底后应补 ${expectedAmount === null ? '待核定' : formatMoney(expectedAmount)}。`,
          '关闭后不可撤销，不能再改回待补发；请确认已线下补付或有证据无需补发。',
          `原结算、原工资行和本条补发记录都保留，核对依据「${reason.trim()}」记入工单日志。`,
        ]}
        confirmText="确认关闭待补工资" />
    </ConfirmActionController>
    {state && <p role="status" className={state.ok ? 'text-muted-foreground' : 'text-destructive'}>{state.message}{reloginLink(state.message)}</p>}
  </form>;
}

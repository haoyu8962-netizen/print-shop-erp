'use client';

import { useId } from 'react';
import {
  lockPieceworkSettlementAction,
  lockPieceworkSettlementDayAction,
  markPieceworkSettlementPaidAction,
  type PieceworkSettlementBatchMutationResult,
  type PieceworkSettlementMutationResult,
} from '@/actions/owner-piecework-settlement';
import { Button } from '@/components/ui/button';
import { ActionNotice, ConfirmActionController, ConfirmActionDialog, useRecoverableActionState, toStatusError, reloginLink, failureTitle } from '@/components/ui-business';
import { formatMoney } from '@/lib/dashboard/format';
import { formatYmd } from '@/lib/format/dates';

function actionError(
  state: PieceworkSettlementBatchMutationResult | null,
): string | null {
  if (state?.status === 'error') return state.message;
  if (state?.status === 'invalid') {
    return Object.values(state.fieldErrors).flat()[0] ?? '请刷新后重试';
  }
  return null;
}

export function LockPieceworkSettlementForm({
  reporterId,
  reporterName,
  workDate,
  reportCount,
  amount,
  previewBasis,
  returnTo,
}: {
  reporterId: string;
  reporterName: string;
  workDate: string;
  reportCount: number;
  amount: string;
  previewBasis: string;
  returnTo: string;
}) {
  const formId = useId();
  const bound = lockPieceworkSettlementAction.bind(
    null,
    reporterId,
    workDate,
  );
  const [state, action, pending] = useRecoverableActionState<
    PieceworkSettlementMutationResult,
    FormData
  >(bound, toStatusError);
  const error = pending ? null : actionError(state);
  return (
    <div className="space-y-2">
      <form id={formId} action={action} aria-busy={pending} className="contents">
        <input type="hidden" name="returnTo" value={returnTo} />
        <input type="hidden" name="previewAmount" value={amount} />
        <input type="hidden" name="previewBasis" value={previewBasis} />
      </form>
      <ConfirmActionController level="L2"
        trigger={
          <Button type="button" size="sm" variant="outline" disabled={pending}>
            {pending ? '正在锁定…' : '锁定结算'}
          </Button>
        }
        formId={formId}
        disabled={pending}>
        <ConfirmActionDialog action={`结算 ${reporterName} ${formatYmd(workDate)} 的工资`} changes={[{label: reportCount ? `${reportCount} 条报工及适用日薪` : '出勤日薪或非计件生产日薪', old: "未结算", new: formatMoney(amount)}]} consequences={[
          '锁定后当日考勤和结算明细不可修改，补登记须核对补发差额。',
        ]} confirmText="锁定结算" />
      </ConfirmActionController>
      {error ? (
        <ActionNotice tone="error" title={failureTitle('锁定失败', error)} description={error} action={reloginLink(error)} />
      ) : null}
    </div>
  );
}

export function LockPieceworkSettlementDayForm({
  workDate,
  candidateCount,
  returnTo,
}: {
  workDate: string;
  candidateCount: number;
  returnTo: string;
}) {
  const formId = useId();
  const [state, action, pending] = useRecoverableActionState<
    PieceworkSettlementBatchMutationResult,
    FormData
  >(lockPieceworkSettlementDayAction, toStatusError);
  const error = pending ? null : actionError(state);
  const partial = !pending && state?.status === 'partial' ? state : null;
  return (
    <div className="space-y-2">
      <form id={formId} action={action} aria-busy={pending} className="contents">
        <input type="hidden" name="workDate" value={workDate} />
        <input type="hidden" name="returnTo" value={returnTo} />
      </form>
      <ConfirmActionController level="L2"
        trigger={
          <Button type="button" disabled={pending || candidateCount === 0}>
            {pending ? '正在锁定…' : `锁定当日全部（${candidateCount} 人）`}
          </Button>
        }
        formId={formId}
        disabled={pending || candidateCount === 0}>
        <ConfirmActionDialog action={`锁定 ${formatYmd(workDate)} 的全部待结算报工？`} changes={[]} consequences={[
          `结算 ${candidateCount} 人的当日报工，结算明细不可修改。`,
          '当日提成合计后，按适用日薪规则补足；仅有出勤或只完成非计件工艺的师傅也会结算。',
        ]} confirmText="确认批量锁定" />
      </ConfirmActionController>
      {error ? (
        <ActionNotice tone="error" title={failureTitle('批量锁定失败', error)} description={error} action={reloginLink(error)} />
      ) : null}
      {partial ? (
        <ActionNotice tone="warning" title="部分师傅未锁定" description={
          <ul className="space-y-1">
            {partial.locked.length ? <li>本次已锁定 {partial.locked.length} 人：{partial.locked.join('、')}</li> : null}
            {partial.alreadyLocked.length ? <li>此前已锁定 {partial.alreadyLocked.length} 人：{partial.alreadyLocked.join('、')}</li> : null}
            {partial.failures.length ? <li>未锁定 {partial.failures.length} 人，处理后可再次锁定：</li> : null}
            {partial.failures.map((failure, index) => <li key={index}>{failure}</li>)}
            {partial.interruption ? <li>{partial.interruption}</li> : null}
          </ul>
        } />
      ) : null}
    </div>
  );
}

export function MarkPieceworkSettlementPaidForm({
  settlementId,
  reporterName,
  workDate,
  amount,
  returnTo,
  triggerVariant = 'default',
}: {
  settlementId: string;
  reporterName: string;
  workDate: string;
  amount: string;
  returnTo: string;
  /** 列表行内用 outline，整页只有一个主按钮。 */
  triggerVariant?: 'default' | 'outline';
}) {
  const formId = useId();
  const bound = markPieceworkSettlementPaidAction.bind(null, settlementId);
  const [state, action, pending] = useRecoverableActionState<
    PieceworkSettlementMutationResult,
    FormData
  >(bound, toStatusError);
  const error = pending ? null : actionError(state);
  return (
    <div className="space-y-2">
      <form id={formId} action={action} aria-busy={pending} className="contents">
        <input type="hidden" name="returnTo" value={returnTo} />
      </form>
      <ConfirmActionController level="L2"
        trigger={
          <Button type="button" size={triggerVariant === 'outline' ? 'sm' : undefined} variant={triggerVariant} disabled={pending}>
            {pending ? '正在处理…' : '标记已发'}
          </Button>
        }
        formId={formId}
        disabled={pending}>
        <ConfirmActionDialog action={`标记 ${reporterName} ${formatYmd(workDate)} 的工资已发`} changes={[{label: formatMoney(amount), old: "未发放", new: "已发放"}]} consequences={[
          '发放记录不能撤销。',
        ]} confirmText="标记已发" />
      </ConfirmActionController>
      {error ? (
        <ActionNotice tone="error" title={failureTitle('标记发放失败', error)} description={error} action={reloginLink(error)} />
      ) : null}
    </div>
  );
}

'use client';

import { useId } from 'react';
import { closeUndeliveredNotificationAction } from '@/actions/owner-notifications';
import type { NotificationResolutionResult } from '@/actions/owner-notifications.types';
import { Button } from '@/components/ui/button';
import {
  ActionNotice,
  ConfirmActionController,
  ConfirmActionDialog,
  useRecoverableActionState,
  toStatusError,
  reloginLink,
  useKeptReason,
} from '@/components/ui-business';
import { notificationTargetFacts } from './notification-target-facts';
import { useReportedResolutionAction } from './NotificationResolutionReceipt';

/** 自动重试已经停止的未送达消息：填写理由后移出待处理列表，不再补发。 */
export function CloseUndeliveredNotificationAction({
  logId,
  stateVersion,
  message,
  groupName,
}: {
  logId: string;
  stateVersion: number;
  message: string;
  groupName: string | null;
}) {
  const formId = useId();
  const [state, formAction, pending] = useRecoverableActionState<
    NotificationResolutionResult,
    FormData
  >(useReportedResolutionAction(closeUndeliveredNotificationAction, groupName), toStatusError);
  const keptReason = useKeptReason(state);

  return (
    <div className="flex flex-col items-end gap-2">
      <form id={formId} action={formAction} aria-busy={pending}>
        <input type="hidden" name="logId" value={logId} />
        <input type="hidden" name="stateVersion" value={stateVersion} />
      </form>
      <ConfirmActionController level="L3"
        formId={formId}
        disabled={pending}
        trigger={
          <Button type="button" size="sm" variant="outline" disabled={pending}>
            {pending ? '正在处理…' : '不再补发'}
          </Button>
        }
        reasonLabel="不再补发的理由"
        {...keptReason}
        reasonPlaceholder="例如：已通过电话通知对方">
        <ConfirmActionDialog action="不再补发该消息" changes={[]} consequences={[
          ...notificationTargetFacts(message, groupName),
          '该群没有收到这条消息，系统以后也不会再发送。',
          '确认后移出待处理列表，理由会保留在操作记录中。',
        ]} confirmText="确认不再补发" />
      </ConfirmActionController>
      {state?.status === 'error' ? (
        <ActionNotice
          tone="error"
          title={state.message}
          action={reloginLink(state.message)}
          className="max-w-96 p-2 text-left [&_[data-slot=action-notice-title]]:text-xs"
        />
      ) : null}
    </div>
  );
}

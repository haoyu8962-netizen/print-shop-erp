'use client';

import { useId } from 'react';
import { withAppliedActive, type AppliedActiveState } from '@/components/business/master-data/applied-active-state';
import { ActionNotice, useRecoverableActionState, toStatusError, reloginLink, failureTitle } from '@/components/ui-business';
import { ActiveStateConfirmButton } from '@/components/business/master-data/ActiveStateConfirmButton';
import { setMaterialActiveAction } from '@/actions/owner-materials';
import type { MaterialMutationResult } from '@/actions/owner-materials.types';

export function ToggleMaterialActiveButton({
  materialId,
  currentlyActive,
  action = setMaterialActiveAction,
}: {
  materialId: string;
  currentlyActive: boolean;
  action?: (
    id: string,
    isActive: boolean,
  ) => Promise<MaterialMutationResult>;
}) {
  const formId = useId();
  const nextActive = !currentlyActive;
  const [state, formAction, pending] = useRecoverableActionState<
    AppliedActiveState<MaterialMutationResult>,
    FormData
  >(async () => withAppliedActive(await action(materialId, nextActive), nextActive), (message) => withAppliedActive(toStatusError(message), nextActive));

  const visibleState = pending ? null : state;
  const error = visibleState?.status === 'error' ? visibleState.message : null;
  const success = visibleState?.status === 'success';

  return (
    <div className="space-y-2">
      <form id={formId} action={formAction} aria-busy={pending} />
      <ActiveStateConfirmButton
        entityLabel="物料"
        currentlyActive={currentlyActive}
        pending={pending}
        formId={formId}
        deactivateImpactItems={[
          '该物料不再出现在新工单的可选项中',
          '已有工单和历史记录不会改变',
        ]}
      />
      {error ? (
        <ActionNotice
          tone="error"
          title={failureTitle(visibleState?.appliedActive ? '物料启用失败' : '物料停用失败', error)}
          description={error}
          action={reloginLink(error)}
        />
      ) : null}
      {success ? (
        <ActionNotice
          tone="success"
          title={visibleState?.appliedActive ? '物料已启用' : '物料已停用'}
        />
      ) : null}
    </div>
  );
}

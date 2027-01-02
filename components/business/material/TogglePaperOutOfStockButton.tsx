'use client';

import { useId } from 'react';
import { setPaperOutOfStockAction } from '@/actions/owner-materials';
import type { MaterialMutationResult } from '@/actions/owner-materials.types';
import { Button } from '@/components/ui/button';
import {
  ActionNotice,
  ConfirmActionController,
  ConfirmActionDialog,
  useRecoverableActionState,
  toStatusError,
  reloginLink,
  failureTitle,
} from '@/components/ui-business';

const IN_STOCK_LABEL = '正常供应';
const OUT_OF_STOCK_LABEL = '缺货';

export function TogglePaperOutOfStockButton({
  paperId,
  outOfStock,
}: {
  paperId: string;
  outOfStock: boolean;
}) {
  const formId = useId();
  const [state, formAction, pending] = useRecoverableActionState<
    MaterialMutationResult,
    FormData
  >(setPaperOutOfStockAction.bind(null, paperId, !outOfStock), toStatusError);

  const visibleState = pending ? null : state;
  const actionLabel = outOfStock ? '恢复供应' : '标记缺货';

  return (
    <div className="space-y-2">
      <form id={formId} action={formAction} aria-busy={pending} />
      <ConfirmActionController
        level="L2"
        trigger={
          <Button
            variant="outline"
            disabled={pending}
            aria-busy={pending}
            className="min-h-11"
          >
            {pending ? `正在${actionLabel}…` : actionLabel}
          </Button>
        }
        formId={formId}
        disabled={pending}
      >
        <ConfirmActionDialog
          action={actionLabel}
          changes={[
            {
              label: '供应状态',
              old: outOfStock ? OUT_OF_STOCK_LABEL : IN_STOCK_LABEL,
              new: outOfStock ? IN_STOCK_LABEL : OUT_OF_STOCK_LABEL,
            },
          ]}
          consequences={
            outOfStock
              ? ['销售可以重新选用这种纸张建单', '历史工单不会改变']
              : [
                  '销售工作台显示这种纸张缺货，用它的产品不能报价',
                  '新工单不能选用这种纸张，已选用的不能报价和提交',
                  '修改申请不能改选使用这种纸张的规格',
                  '已提交的工单不会改变，仍可改数量和取消结算',
                ]
          }
          confirmText={actionLabel}
        />
      </ConfirmActionController>
      {visibleState?.status === 'error' ? (
        <ActionNotice
          tone="error"
          title={failureTitle('供应状态没有保存', visibleState.message)}
          description={visibleState.message}
          action={reloginLink(visibleState.message)}
        />
      ) : null}
      {visibleState?.status === 'success' && visibleState.message ? (
        <ActionNotice tone="success" title={visibleState.message} />
      ) : null}
    </div>
  );
}

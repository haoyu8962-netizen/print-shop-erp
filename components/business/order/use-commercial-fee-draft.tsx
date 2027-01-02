'use client';

import { startTransition, useId, useState } from 'react';
import type { OrderCommercialDetailMutationResult } from '@/actions/order.types';
import { Button } from '@/components/ui/button';
import { ActionNotice } from '@/components/ui-business';
import type { CommercialFeeRecovery } from './use-commercial-fee-recovery';

type Result = OrderCommercialDetailMutationResult | null;
type Action = Parameters<CommercialFeeRecovery['run']>[1];
type Draft<Values> = { edits: Partial<Values>; saved: Values; priceRevision: number };

/**
 * 没有改动的费用行直接显示已保存的内容；有改动时保留开始填写时的内容和价格版本，
 * 价格版本变化后须先核对，避免用旧金额覆盖新金额。
 */
export function useCommercialFeeDraft<Values extends Record<string, string>>(
  saved: Values,
  priceRevision: number,
  recovery: CommercialFeeRecovery,
) {
  const [draft, setDraft] = useState<Draft<Values> | null>(null);
  const rowId = useId();
  const isOutdated = draft !== null && draft.priceRevision !== priceRevision;

  function change<Key extends keyof Values>(key: Key, value: Values[Key]) {
    setDraft((current) => {
      const base = current ?? { edits: {}, saved, priceRevision };
      return keepChanges({ ...base, edits: { ...base.edits, [key]: value } as Partial<Values> });
    });
  }

  async function submit(action: Action, previous: Result, input: unknown): Promise<Result> {
    const result = await recovery.run(rowId, action, previous, input);
    if (result !== previous && result?.status === 'success') startTransition(() => setDraft(null));
    return result;
  }

  return {
    values: { ...(draft?.saved ?? saved), ...draft?.edits } as Values,
    isDirty: draft !== null,
    isOutdated,
    /** 开始填写后，已保存内容中又有变化的字段。 */
    updatedFields: isOutdated
      ? Object.keys(saved).filter((key) => saved[key] !== draft.saved[key])
      : [],
    expectedPriceRevision: draft?.priceRevision ?? priceRevision,
    change,
    submit,
    isLatest: (action: Action) => recovery.isLatest(rowId, action),
    discard: () => setDraft(null),
    /** 核对后继续：改过的字段保留输入，其余字段采用最新内容。 */
    keepEdits: () =>
      setDraft((current) => current && keepChanges({ edits: current.edits, saved, priceRevision })),
  };
}

function keepChanges<Values extends Record<string, string>>(draft: Draft<Values>): Draft<Values> | null {
  const edits = Object.fromEntries(
    Object.entries(draft.edits).filter(([key, value]) => value !== draft.saved[key]),
  ) as Partial<Values>;
  return Object.keys(edits).length > 0 ? { ...draft, edits } : null;
}

export function CommercialFeeUpdatedNotice({
  latest,
  isNew,
  onKeep,
  onDiscard,
}: {
  latest: string[];
  isNew: boolean;
  onKeep: () => void;
  onDiscard: () => void;
}) {
  return (
    <ActionNotice
      tone="warning"
      title="工单费用已更新，请核对后再保存"
      description={latest.length > 0 ? `最新内容：${latest.join('；')}` : undefined}
      action={
        <div className="flex flex-wrap gap-2">
          <Button type="button" size="sm" variant="outline" onClick={onKeep}>保留我的修改</Button>
          <Button type="button" size="sm" variant="outline" onClick={onDiscard}>
            {isNew ? '清空输入' : '改用最新内容'}
          </Button>
        </div>
      }
    />
  );
}

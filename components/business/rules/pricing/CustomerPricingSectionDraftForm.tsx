'use client';

import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { Check, Save } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { reloginLink, toStatusError, useRecoverableActionState } from '@/components/ui-business';
import type { CustomerPriceBookMutationResult } from '@/actions/customer-price-books.types';
import { usePriceWorkspaceUnsavedTierChanges } from '@/components/business/price/PriceWorkspaceNavigationGuard';

type FormState = CustomerPriceBookMutationResult | null;
type Submission = {
  draftVersion: string;
  result: CustomerPriceBookMutationResult;
} | null;

export type CustomerPricingSectionDraftFormProps = {
  children: ReactNode;
  /** 本页草稿的编号和更新时间。变化后，按旧草稿填写的价格和提示不再保留。 */
  draftVersion: string;
  saveAction?: (
    previousState: FormState,
    formData: FormData,
  ) => Promise<CustomerPriceBookMutationResult>;
};

function MutationFeedback({ state }: { state: FormState }) {
  if (!state) return null;
  if (state.status === 'success') {
    return (
      <p role="status" className="flex items-center gap-2 text-sm text-success-foreground">
        <Check aria-hidden="true" className="size-4" />
        调价草稿已保存。
      </p>
    );
  }
  if (state.status === 'error') {
    return (
      <p role="alert" className="admin-wrap-anywhere text-sm text-destructive">
        {state.message}{reloginLink(state.message)}
      </p>
    );
  }
  const messages = [...new Set(Object.values(state.fieldErrors).flat())];
  return (
    <div role="alert" className="text-sm text-destructive">
      <p className="font-medium">请先修正未保存的价格：</p>
      <ul className="mt-1 list-disc space-y-1 pl-5">
        {messages.map((message) => (
          <li key={message} className="admin-wrap-anywhere">
            {message}
          </li>
        ))}
      </ul>
    </div>
  );
}

export function CustomerPricingSectionDraftForm({
  children,
  draftVersion,
  saveAction,
}: CustomerPricingSectionDraftFormProps) {
  const [editedVersion, setEditedVersion] = useState<string | null>(null);
  const dirty = editedVersion === draftVersion;
  const clearUnsavedChanges = usePriceWorkspaceUnsavedTierChanges(dirty ? 1 : 0);
  const submitAction = useCallback(
    async (previous: Submission, formData: FormData): Promise<Submission> => {
      if (!saveAction) return null;
      const result = await saveAction(previous?.result ?? null, formData);
      if (result.status === 'success') {
        setEditedVersion(null);
        clearUnsavedChanges();
      }
      return { draftVersion, result };
    },
    [clearUnsavedChanges, draftVersion, saveAction],
  );
  const [submission, formAction, pending] = useRecoverableActionState<Submission, FormData>(
    submitAction,
    (message) => ({ draftVersion, result: toStatusError(message) }),
  );
  const saved = submission?.result.status === 'success';

  const formRef = useRef<HTMLFormElement>(null);
  const shownVersionRef = useRef(draftVersion);
  useEffect(() => {
    if (shownVersionRef.current === draftVersion) return;
    formRef.current?.reset();
    shownVersionRef.current = draftVersion;
  }, [draftVersion]);

  // 停用输入框会丢失焦点，收到结果后还给提交时所在的控件。
  const submitFocusRef = useRef<Element | null>(null);
  useEffect(() => {
    if (pending) return;
    const target = submitFocusRef.current;
    submitFocusRef.current = null;
    if (target instanceof HTMLElement && document.activeElement === document.body) {
      target.focus({ preventScroll: true });
    }
  }, [pending]);

  if (!saveAction) return children;

  return (
    <form
      ref={formRef}
      action={formAction}
      aria-busy={pending}
      className="min-w-0"
      onSubmit={() => {
        submitFocusRef.current = document.activeElement;
      }}
      onChange={() => setEditedVersion(draftVersion)}
      // 表单提交完成后会自动重置。被拒时保留已填价格；保存成功或草稿已更新时按最新价格显示。
      onReset={(event) => {
        if (!saved && shownVersionRef.current === draftVersion) event.preventDefault();
      }}
    >
      {/* 等待结果时改动的价格不在本次提交内，收到结果后才能继续填写。 */}
      <fieldset disabled={pending} className="min-w-0">
        {children}
      </fieldset>
      <div className="sticky bottom-3 z-10 mt-4 flex min-w-0 flex-col gap-3 rounded-xl border bg-background/95 p-3 shadow-sm backdrop-blur sm:flex-row sm:items-center sm:justify-between">
        <MutationFeedback
          state={saved || submission?.draftVersion === draftVersion
            ? submission?.result ?? null
            : null}
        />
        <Button
          type="submit"
          className="min-h-11 shrink-0"
          disabled={pending || !dirty}
        >
          <Save aria-hidden="true" />
          {pending ? '正在保存…' : '保存调价草稿'}
        </Button>
      </div>
    </form>
  );
}

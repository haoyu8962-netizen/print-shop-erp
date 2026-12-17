'use client';
import type { SampleOrderEditorSnapshot } from '@/components/business/order/order-creation-editor';
import { useCallback, useEffect, useId, useState } from 'react';
import { useOrderLeaveReport, type LocalDraftSaveFailure } from '@/components/business/order/order-creation-leave';
import { isOrderSubmissionId } from '@/components/business/order/order-form-local-draft';
import type { OrderCreationLifecycle } from '@/components/business/order/order-creation-editor';
import { z } from 'zod';
import { createOrderSchema, type CreateOrderInput } from '@/lib/auth/schemas';
import type { OrderPurposeValue } from '@/lib/order/purpose';
import { workbenchItemQuoteSchema } from '@/lib/workbench/item-quote';
import {
  EMPTY_SAMPLE_FORM,
  type SampleOrderFormState,
  type SampleOrderContext,
  type SavedSampleDraft,
} from '@/components/business/order/SampleOrderForm';

const sampleContextSchema = z.object({
  customName: createOrderSchema.shape.customName,
  packageRequirement: createOrderSchema.shape.packageRequirement,
  externalSalesUserId: createOrderSchema.shape.externalSalesUserId,
  promisedDate: createOrderSchema.shape.promisedDate,
  isUrgent: createOrderSchema.shape.isUrgent,
  expressCode: createOrderSchema.shape.expressCode,
});

export function useSampleWorkbenchDraft(
  item: CreateOrderInput['items'][number],
  setItem: (item: CreateOrderInput['items'][number]) => void,
  draftScope: string,
  initial?: { lifecycle?: OrderCreationLifecycle; purposeStorageKey?: string; purpose: 'SAMPLE_SHIPMENT' | 'PROOF'; form: SampleOrderFormState; context?: SampleOrderContext; editorSnapshot?: SampleOrderEditorSnapshot; onEditorSnapshot?: (snapshot: SampleOrderEditorSnapshot) => void; onExternalSalesChange?: (externalSalesUserId: string | null) => void },
) {
  // Initial entry values are captured once; later edits belong to this draft.
  const [entryInitial] = useState(initial);
  const fallbackId = useId();
  const [persistedContent, setPersistedContent] = useState<string | null>(initial?.editorSnapshot?.persistedContent ?? null);
  const [purpose, setPurpose] = useState<OrderPurposeValue>(initial?.editorSnapshot?.purpose ?? initial?.purpose ?? 'STANDARD');
  const [context, setContext] = useState(initial?.editorSnapshot?.context ?? initial?.context);
  const [specialBusy, setSpecialBusy] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [sampleForm, setSampleForm] =
    useState<SampleOrderFormState>(initial?.editorSnapshot?.form ?? initial?.form ?? EMPTY_SAMPLE_FORM);
  const [sampleDraft, setSampleDraft] = useState<SavedSampleDraft | null>(initial?.editorSnapshot?.draft ?? null);
  /** 工作台没有建单列表，建单编号随样品草稿保存；新建工单页使用列表中该工单的编号。 */
  const [draftSubmissionId, setDraftSubmissionId] = useState<string | null>(null);
  const [draftReady, setDraftReady] = useState(Boolean(initial?.editorSnapshot));
  const sampleStorageKey = `workbench-sample:v1:${draftScope}`;
  const specialLocked = specialBusy || sampleDraft !== null;
  useEffect(() => {
    if (entryInitial?.editorSnapshot) return;
    // Storage is scoped to the signed-in user. Restored facts still go through
    // the command schema; no cached quote is accepted as a price.
    Promise.resolve().then(() => {
      try {
        const raw = window.sessionStorage.getItem(sampleStorageKey);
        if (raw) {
          const saved = JSON.parse(raw);
          if (
            saved.purpose === 'PROOF' ||
            saved.purpose === 'SAMPLE_SHIPMENT'
          ) {
            const fields = saved.form;
            if (
              fields &&
              Object.keys(EMPTY_SAMPLE_FORM).every(
                (key) =>
                  typeof fields[key] ===
                  typeof EMPTY_SAMPLE_FORM[key as keyof SampleOrderFormState],
              )
            ) {
              if (!entryInitial) setPurpose(saved.purpose);
              setSampleForm(fields);
              const restoredContext = sampleContextSchema.safeParse(saved.context);
              if (restoredContext.success) setContext(restoredContext.data);
              if (
                saved.purpose === 'PROOF' &&
                workbenchItemQuoteSchema.safeParse({ item: saved.item }).success
              )
                setItem(saved.item);
              if (
                saved.draft &&
                typeof saved.draft.orderId === 'string' &&
                Array.isArray(saved.draft.itemIds) &&
                saved.draft.itemIds.every(
                  (id: unknown) => typeof id === 'string',
                )
              )
                setSampleDraft(saved.draft);
              if (isOrderSubmissionId(saved.submissionId)) setDraftSubmissionId(saved.submissionId);
            }
          }
        }
      } catch {
        /* Storage may be unavailable; server drafts remain accessible. */
      }
      setDraftReady(true);
    });
  }, [sampleStorageKey, setItem, entryInitial]);
  const draftContent = { purpose, item, form: sampleForm, draft: sampleDraft, context, submissionId: draftSubmissionId };
  const content = JSON.stringify(draftContent);
  const purposeStorageKey = initial?.purposeStorageKey;
  const persist = useCallback((): LocalDraftSaveFailure | null => {
    if (!draftReady) return 'unavailable';
    try {
      if (purpose === 'STANDARD') window.sessionStorage.removeItem(sampleStorageKey);
      else {
        window.sessionStorage.setItem(sampleStorageKey, content);
        if (purposeStorageKey) window.sessionStorage.setItem(purposeStorageKey, purpose);
      }
      setPersistedContent(content);
      return null;
    } catch { return 'storage'; }
  }, [draftReady, purpose, sampleStorageKey, content, purposeStorageKey]);
  useEffect(() => {
    if (!draftReady) return;
    let cancelled = false;
    queueMicrotask(() => { if (!cancelled) persist(); });
    return () => { cancelled = true; };
  }, [draftReady, persist]);
  useOrderLeaveReport(`${initial?.lifecycle?.submissionId ?? fallbackId}:sample`, {
    active: purpose !== 'STANDARD', dirty: draftReady && purpose !== 'STANDARD' && content !== persistedContent,
    pendingFileCount: 0, submitted: Boolean(sampleDraft), busy: specialBusy || uploading,
  }, persist);
  const onEditorSnapshot = initial?.onEditorSnapshot;
  useEffect(() => {
    if (draftReady && (purpose === 'SAMPLE_SHIPMENT' || purpose === 'PROOF')) {
      onEditorSnapshot?.({ purpose, item, form: sampleForm, context, draft: sampleDraft, persistedContent });
    }
  }, [draftReady, purpose, item, sampleForm, context, sampleDraft, onEditorSnapshot, persistedContent]);

  const entryLifecycle = initial?.lifecycle;
  /** 编号在首次请求之前写入本机，没有收到保存结果时刷新或改内容都沿用同一编号。 */
  function beginSubmission() {
    const current = entryLifecycle?.submissionId ?? draftSubmissionId;
    if (current) return current;
    const submissionId = crypto.randomUUID();
    setDraftSubmissionId(submissionId);
    try {
      window.sessionStorage.setItem(sampleStorageKey, JSON.stringify({ ...draftContent, submissionId }));
    } catch {
      /* 本机存储不可用时，同一页面内仍沿用这个编号。 */
    }
    return submissionId;
  }

  function clearSampleDraft() {
    setSampleDraft(null);
    setDraftSubmissionId(null);
    setSampleForm(EMPTY_SAMPLE_FORM);
    setContext(undefined);
    try {
      window.sessionStorage.removeItem(sampleStorageKey);
    } catch {
      /* Optional local cache. */
    }
  }
  const onExternalSalesChange = initial?.onExternalSalesChange;
  const sampleFormProps = {
    context,
    // The administrator's salesperson choice belongs to this sample draft and,
    // on the new-order page, is written back to the shared order form.
    onContextChange: (next: SampleOrderContext) => {
      setContext(next);
      onExternalSalesChange?.(next.externalSalesUserId ?? null);
    },
    value: sampleForm,
    onChange: setSampleForm,
    draft: sampleDraft,
    onDraftChange: setSampleDraft,
    beginSubmission,
    onSaveAsNew: entryLifecycle ? entryLifecycle.onSaveAsNew : () => setDraftSubmissionId(null),
    onComplete: clearSampleDraft,
    onBusyChange: setSpecialBusy,
    onUploadingChange: setUploading,
  };
  return { purpose, setPurpose, specialLocked, sampleFormProps };
}

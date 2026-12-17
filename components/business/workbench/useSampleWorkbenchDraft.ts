'use client';
import type { SampleOrderEditorSnapshot } from '@/components/business/order/order-creation-editor';
import { useCallback, useEffect, useId, useState } from 'react';
import { useOrderLeaveReport, type LocalDraftSaveFailure } from '@/components/business/order/order-creation-leave';
import type { OrderCreationLifecycle } from '@/components/business/order/order-creation-editor';
import type { CreateOrderInput } from '@/lib/auth/schemas';
import type { OrderPurposeValue } from '@/lib/order/purpose';
import { parseSampleDraft, type SampleDraftLoss } from './sample-draft';
import {
  EMPTY_SAMPLE_FORM,
  type SampleOrderFormState,
  type SampleOrderContext,
  type SavedSampleDraft,
} from '@/components/business/order/sample-order-types';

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
  /** 样品有自己的建单编号，随样品草稿保存；新建工单页里普通单的编号留给普通单。 */
  const [draftSubmissionId, setDraftSubmissionId] = useState<string | null>(initial?.editorSnapshot?.submissionId ?? null);
  const [draftReady, setDraftReady] = useState(Boolean(initial?.editorSnapshot));
  const [draftLoss, setDraftLoss] = useState<SampleDraftLoss | null>(null);
  const sampleStorageKey = `workbench-sample:v1:${draftScope}`;
  const unreadableKey = `${sampleStorageKey}:unreadable`;
  const specialLocked = specialBusy || sampleDraft !== null;
  useEffect(() => {
    if (entryInitial?.editorSnapshot) return;
    // Storage is scoped to the signed-in user. Restored facts still go through
    // the command schema; no cached quote is accepted as a price.
    Promise.resolve().then(() => {
      try {
        const raw = window.sessionStorage.getItem(sampleStorageKey);
        const saved = raw ? parseSampleDraft(raw) : null;
        if (saved) {
          if (!entryInitial) setPurpose(saved.purpose);
          setSampleForm(saved.form);
          if (saved.context) setContext(saved.context);
          if (saved.item) setItem(saved.item);
          if (saved.draft) setSampleDraft(saved.draft);
          if (saved.submissionId) setDraftSubmissionId(saved.submissionId);
        }
        const loss = saved ? saved.loss : raw ? 'all' : null;
        if (raw && loss) {
          setDraftLoss(loss);
          // 接下来的自动保存会写入新内容，无法恢复的原内容另存一份。
          window.sessionStorage.setItem(unreadableKey, raw);
        }
      } catch {
        /* Storage may be unavailable; server drafts remain accessible. */
      }
      setDraftReady(true);
    });
  }, [sampleStorageKey, unreadableKey, setItem, entryInitial]);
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
      onEditorSnapshot?.({ purpose, item, form: sampleForm, context, draft: sampleDraft, submissionId: draftSubmissionId, persistedContent });
    }
  }, [draftReady, purpose, item, sampleForm, context, sampleDraft, draftSubmissionId, onEditorSnapshot, persistedContent]);

  /** 编号在首次请求之前写入本机，没有收到保存结果时刷新或改内容都沿用同一编号。 */
  function beginSubmission() {
    if (draftSubmissionId) return draftSubmissionId;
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
    setDraftLoss(null);
    try {
      window.sessionStorage.removeItem(sampleStorageKey);
      window.sessionStorage.removeItem(unreadableKey);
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
    onSaveAsNew: () => setDraftSubmissionId(null),
    onComplete: clearSampleDraft,
    onBusyChange: setSpecialBusy,
    onUploadingChange: setUploading,
  };
  return { purpose, setPurpose, specialLocked, sampleFormProps, draftLoss: sampleDraft ? null : draftLoss };
}

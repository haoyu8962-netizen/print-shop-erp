'use client';

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import type { LocalDraftSaveFailure } from './order-creation-leave';
import { sameOrderDraftContent } from './order-draft-store';
import {
  parseLocalOrderFormDraft,
  serializeLocalOrderFormDraft,
  type LocalDraftSubmission,
  type LocalOrderFormDraftPricingScope,
} from './order-form-local-draft';

const STORAGE_UNAVAILABLE = '__local-draft-storage-unavailable__';

function subscribeToBrowserStorage(onStoreChange: () => void) {
  window.addEventListener('storage', onStoreChange);
  return () => window.removeEventListener('storage', onStoreChange);
}
const getServerSnapshot = () => null;

/** changed：其他标签页改过这份草稿；removed：已在其他标签页建单或移除。 */
export type LocalDraftConflict = 'changed' | 'removed';

/**
 * 一张待建工单在本机的草稿。写入和删除前都核对本页上次读写的内容，
 * 其他标签页改过时不覆盖也不删除，由使用者选择保留哪一份。
 */
export function useStoredOrderDraft({ storageKey, pricingScope, submissionId, decided }: {
  storageKey: string;
  pricingScope: LocalOrderFormDraftPricingScope;
  submissionId: string;
  /** 已恢复、放弃或写入过草稿；此前以本机现有内容为准。 */
  decided: boolean;
}) {
  const read = useCallback(() => {
    try {
      return window.localStorage.getItem(storageKey);
    } catch {
      return STORAGE_UNAVAILABLE;
    }
  }, [storageKey]);
  const snapshot = useSyncExternalStore(subscribeToBrowserStorage, read, getServerSnapshot);
  const unavailable = snapshot === STORAGE_UNAVAILABLE;
  const raw = unavailable ? null : snapshot;
  const stored = useMemo(() => (raw ? parseLocalOrderFormDraft(raw, pricingScope) : null), [raw, pricingScope]);

  // 打开页面时没有草稿的，之后出现的内容来自其他标签页，不再当作待恢复草稿。
  const [openedWith] = useState(() => {
    const value = read();
    return value === STORAGE_UNAVAILABLE ? null : value;
  });
  const [openedAt] = useState(() => new Date().toISOString());
  const knownRef = useRef(openedWith);
  const submissionRef = useRef<LocalDraftSubmission | null>(null);
  const [conflict, setConflict] = useState<LocalDraftConflict | null>(null);
  const following = openedWith !== null && !decided;
  useEffect(() => {
    if (following) knownRef.current = raw;
  }, [following, raw]);

  const save = useCallback((values: unknown, savedAt: Date, submissionStarted = false): LocalDraftSaveFailure | null => {
    if (!submissionRef.current) {
      const opened = openedWith ? parseLocalOrderFormDraft(openedWith, pricingScope) : null;
      submissionRef.current = { submissionId, startedAt: opened?.startedAt ?? opened?.savedAt ?? openedAt,
        ...(opened?.submissionStarted ? { submissionStarted: true } : {}) };
    }
    if (submissionStarted) submissionRef.current = { ...submissionRef.current, submissionStarted };
    const serialized = serializeLocalOrderFormDraft(values, pricingScope, savedAt, submissionRef.current);
    if (!serialized) return 'unserializable';
    try {
      const current = window.localStorage.getItem(storageKey);
      const readable = current === null || parseLocalOrderFormDraft(current, pricingScope) !== null;
      if (readable && !sameOrderDraftContent(current, knownRef.current) && !sameOrderDraftContent(current, serialized)) {
        setConflict(current === null ? 'removed' : 'changed');
        return 'conflict';
      }
      window.localStorage.setItem(storageKey, serialized);
      knownRef.current = serialized;
      setConflict(null);
      return null;
    } catch {
      return 'storage';
    }
  }, [openedAt, openedWith, pricingScope, storageKey, submissionId]);

  /** 返回删除的原文；存储不可用时抛出，由调用方说明。 */
  const remove = useCallback((): string | null => {
    const current = window.localStorage.getItem(storageKey);
    if (!sameOrderDraftContent(current, knownRef.current)) return null;
    window.localStorage.removeItem(storageKey);
    knownRef.current = null;
    setConflict(null);
    return current;
  }, [storageKey]);

  /** 改用其他标签页最后保存的内容。 */
  const readLatest = useCallback(() => {
    const latest = read();
    const draft = latest && latest !== STORAGE_UNAVAILABLE ? parseLocalOrderFormDraft(latest, pricingScope) : null;
    if (!draft) return null;
    knownRef.current = latest;
    setConflict(null);
    return draft;
  }, [pricingScope, read]);

  return {
    unavailable,
    unreadable: raw !== null && !stored,
    pending: following ? stored : null,
    conflict,
    save,
    remove,
    readLatest,
  };
}

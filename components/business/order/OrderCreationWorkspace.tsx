'use client';

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useOrderCreationLeave } from './order-creation-leave';
import { PageHeader } from '@/components/ui-business';
import { Button } from '@/components/ui/button';
import { OrderCreationResult } from './OrderCreationResult';
import { OrderForm, type OrderFormProps } from './OrderForm';
import type { OrderCreatedEntry, OrderCreationEditor, OrderEditorSnapshot } from './order-creation-editor';
import { entryDraftKey, MAX_BATCH_ORDERS, restoreOrderEntries, type OrderCreationEntry as Entry } from './order-creation-entries';
import { holdOrderDraft } from './order-draft-locks';
import { copyOrderDraft } from './order-draft-store';

/**
 * 审查 #47：批量建单切换工单时保留各张表单实例，不再 `key={active.id}` 重建。
 *
 * 取舍（方案 A `<Activity>` vs 方案 B 全挂载 + `hidden`，最终为 B 的变体）：
 * - `<Activity mode="hidden">` 会卸载 effect；OrderForm 的草稿自动保存、离开守卫、
 *   registerEditor 都要改成「重新可见时再启」，而隐藏态 DOM 仍留在文档里。
 * - 两种方案都把非当前表单留在文档里，而 OrderForm / OrderFormB 大量使用静态 id
 *   （`customName`、`externalSalesUserId`、`items.0.name`…）。重复 id 会让
 *   label 关联、FormErrorSummary / 跨工单错误跳转（getElementById）命中别的表单。
 * - 因此每张表单渲染进自己的常驻宿主节点（portal），只有当前工单的宿主被挂进
 *   文档；其余宿主脱离文档保活。React 实例、react-hook-form 状态、effect 全部保留，
 *   文档里任何时刻只有一张表单：id 唯一、只提交/校验/播报当前表单、隐藏实例不可聚焦。
 * - 副作用以 `active` 控制：只有当前实例登记 editor；所有实例上报离开状态，自动保存照常
 *   （各自 draftEntryId 独立）。切换前由 leave.saveDrafts 核对实际保存结果；失败则留在本单。
 *   editor.capture 只保留内存内容与持久化基线，供撤销移除后的重挂载使用。
 */
function whenIdle(task: () => void) {
  if (typeof window.requestIdleCallback === 'function') {
    window.requestIdleCallback(task, { timeout: 1000 });
  } else {
    window.setTimeout(task, 0);
  }
}

/** Each slot uses the existing authorized create/quote/submit flow and a stable command ID. */
export function OrderCreationWorkspace(props: OrderFormProps) {
  const storageKey = `order-creation-batch:v1:${props.draftScope}:${props.workbenchTransferId ?? 'new'}`;
  const [entries, setEntries] = useState<Entry[]>([]);
  const [activeId, setActiveId] = useState('');
  const [singleSubmittedId, setSingleSubmittedId] = useState<string | null>(null);
  const [locked, setLocked] = useState(false);
  const [sampleBusy, setSampleBusy] = useState(false);
  const [removed, setRemoved] = useState<{ entry: Entry; draft: string | null } | null>(null);
  const [storageError, setStorageError] = useState(false);
  /** 样品已完成、普通单内容仍保留的待建工单，以及刚完成的样品工单号。 */
  const [keptOrdinary, setKeptOrdinary] = useState<{ id: string; orderNo: string } | null>(null);
  const [remainingDrafts, setRemainingDrafts] = useState(0);
  const pricingScope = props.externalSalesAccounts ? 'internal' as const : 'external-sales' as const;
  const { draftScope, workbenchTransferId } = props;
  const source = useMemo(() => ({ account: { scope: draftScope, pricingScope }, transferId: workbenchTransferId }),
    [draftScope, pricingScope, workbenchTransferId]);
  const editor = useRef<OrderCreationEditor | null>(null);
  const [snapshots, setSnapshots] = useState<Record<string, OrderEditorSnapshot>>({});
  const entriesRef = useRef<Entry[]>([]);
  const [slot, setSlot] = useState<HTMLDivElement | null>(null);
  const active = entries.find((entry) => entry.id === activeId);
  const showResult = Boolean(active?.done || active?.recovered);
  const entryNavigationLocked = locked || sampleBusy || Boolean(active?.created && !showResult);
  // 离开保护收口在工作台一处：各表单 / 打样入口上报状态，所有站内离开入口经 leave.guard。
  const leave = useOrderCreationLeave({
    labelFor: (key) => {
      if (entries.length <= 1) return '本单';
      const index = entries.findIndex((entry) => entry.id === key.split(':')[0]);
      return index < 0 ? '已移除的工单' : `工单 ${index + 1}`;
    },
    removedFileCount: removed ? snapshots[removed.entry.id]?.files.flat().length ?? 0 : 0,
  });

  const navigationLocked = entryNavigationLocked || leave.pending;

  useEffect(() => {
    let cancelled = false;
    void restoreOrderEntries(storageKey, source).then(({ entries: restored, remaining }) => {
      if (cancelled) return;
      setRemainingDrafts(remaining);
      try { sessionStorage.setItem(storageKey, JSON.stringify(restored)); } catch { setStorageError(true); }
      entriesRef.current = restored;
      setEntries(restored);
      setActiveId(restored.find((entry) => !entry.created)?.id ?? restored[0].id);
    });
    return () => { cancelled = true; };
  }, [storageKey, source]);

  const saveEntries = useCallback((next: Entry[]) => {
    try {
      sessionStorage.setItem(storageKey, JSON.stringify(next));
      setStorageError(false);
    } catch { setStorageError(true); }
    entriesRef.current = next;
    setEntries(next);
  }, [storageKey]);

  const registerEditor = useCallback((value: OrderCreationEditor | null) => {
    editor.current = value;
    if (value) setLocked(!value.canLeave);
  }, []);

  function retainCurrent() {
    if (leave.pending) return false;
    if (showResult) return true;
    if (!editor.current?.canLeave || navigationLocked) return false;
    if (!leave.saveDrafts(activeId)) return false;
    const snapshot = editor.current.capture();
    setSnapshots((current) => ({ ...current, [activeId]: snapshot }));
    return true;
  }

  function addOrder() {
    if (!retainCurrent() || entries.length >= MAX_BATCH_ORDERS) return;
    const entry = { id: crypto.randomUUID() };
    saveEntries([...entries, entry]);
    setActiveId(entry.id);
    setLocked(false);
  }

  function removeCurrent() {
    if (entries.length <= 1 || !active || active.created || !retainCurrent()) return;
    const next = entries.filter((entry) => entry.id !== activeId);
    setRemoved({ entry: active, draft: editor.current?.discardDraft() ?? null });
    saveEntries(next);
    setActiveId(next[0].id);
  }

  function undoRemove() {
    if (!removed || !retainCurrent()) return;
    saveEntries([...entries, removed.entry]);
    if (removed.draft) writeDraft(entryDraftKey(source, removed.entry), removed.draft);
    setActiveId(removed.entry.id);
    setRemoved(null);
  }

  function writeDraft(key: string, draft: string) {
    try { localStorage.setItem(key, draft); return true; } catch { setStorageError(true); return false; }
  }

  /** 内容换成新的建单编号继续填写，原编号及其草稿保持不变。 */
  function saveAsNew(entryId: string) {
    const snapshot = editor.current?.capture();
    if (!snapshot) return;
    const entry = { id: crypto.randomUUID() };
    setSnapshots((current) => ({ ...current, [entry.id]: { ...snapshot, persistedValues: null } }));
    saveEntries(entriesRef.current.map((current) => current.id === entryId ? entry : current));
    setActiveId(entry.id);
  }

  function settleLocalDraft(entry: Entry, createAnother: boolean) {
    const key = entryDraftKey(source, entry);
    const replacement: Entry = { id: crypto.randomUUID() };
    try {
      const draft = localStorage.getItem(key);
      if (createAnother && draft) {
        localStorage.setItem(entryDraftKey(source, replacement), copyOrderDraft(draft, replacement.id));
        setActiveId(replacement.id);
      }
      localStorage.removeItem(key);
      saveEntries(entriesRef.current.map((current) => {
        if (current.id !== entry.id) return current;
        return createAnother && draft ? replacement : { ...entry, localDraft: false };
      }));
    } catch { setStorageError(true); }
  }

  function created(entryId: string, result: OrderCreatedEntry) {
    saveEntries(entriesRef.current.map((entry) => entry.id === entryId ? { ...entry, created: result } : entry));
    setLocked(true);
  }

  function completed(entryId: string, result: OrderCreatedEntry) {
    const entry = entriesRef.current.find((current) => current.id === entryId);
    const created = { ...result, orderNo: entry?.created?.orderNo ?? result.orderNo };
    // 样品完成时，同一张待建工单里的普通单可能还有没上传的文件：表单和原编号都留给普通单。
    const ordinary = entry && leave.losesWork(entryId) ? { id: entry.id, primary: entry.primary } : null;
    setKeptOrdinary(ordinary && { id: ordinary.id, orderNo: created.orderNo });
    if (entriesRef.current.length === 1) {
      if (ordinary) {
        saveEntries([ordinary]);
        setLocked(false);
        return;
      }
      // 单张工单的成功页由当前表单显示。批量流程的 done 标记会卸载该表单。
      if (result.intent === 'submit') setSingleSubmittedId(entryId);
      try { sessionStorage.removeItem(storageKey); } catch { setStorageError(true); }
      return;
    }
    const next = entriesRef.current.flatMap((current): Entry[] => {
      if (current.id !== entryId) return [current];
      return ordinary ? [{ id: crypto.randomUUID(), done: true, created }, ordinary] : [{ ...current, done: true, created }];
    });
    saveEntries(next);
    setSnapshots((current) => { const next = { ...current }; delete next[entryId]; return next; });
    setLocked(false);
    const unfinished = next.find((entry) => !entry.created && !entry.done);
    if (unfinished) setActiveId(unfinished.id);
  }

  const canStartNextBatch = entries.length > 0 && entries.every((entry) => entry.created) && showResult && !sampleBusy;

  function startNextBatch() {
    if (!canStartNextBatch || leave.pending) return;
    const entry = { id: crypto.randomUUID() };
    saveEntries([entry]);
    setActiveId(entry.id);
    setRemoved(null);
    setSnapshots({});
    setLocked(false);
  }

  const isComplete = (entry: Entry) => entry.done || entry.id === singleSubmittedId;
  const liveEntries = entries.filter((entry) => !entry.done && !entry.recovered);
  const formVisible = Boolean(active && !(showResult && active.created));
  if (!active) return <p role="status" className="p-4 text-sm text-muted-foreground">正在恢复建单草稿…</p>;
  const resultHref = active.created ? `/orders/${active.created.orderId}${active.created.intent === 'fees' ? '#admin-fee-editor' : ''}` : '';
  return <leave.Provider value={leave.context}><div className="mx-auto w-full min-w-0 max-w-[1440px] space-y-4">
    {/* 表单（含其页头）隐藏时——完成 / 恢复已保存工单——由工作台给出页面 H1（§8.3）。 */}
    {!formVisible ? <PageHeader title="新建工单" back={leave.back('/orders', '返回工单列表')} /> : null}
    {leave.dialog}
    <section aria-label="批量新建工单" className="space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        <Button type="button" variant="outline" disabled={leave.pending || (!showResult && navigationLocked) || entries.length >= MAX_BATCH_ORDERS} onClick={addOrder}>＋ 添加工单</Button>
        {entries.length > 1 && !active.created ? <Button type="button" variant="outline" disabled={navigationLocked} onClick={removeCurrent}>移除当前工单</Button> : null}
        {removed ? <Button type="button" variant="outline" disabled={navigationLocked || entries.length >= MAX_BATCH_ORDERS}
          onClick={undoRemove}>撤销移除</Button> : null}
        {canStartNextBatch ? <Button type="button" variant="outline" onClick={startNextBatch}>开始新一批</Button> : null}
        <nav aria-label="待建工单" className="flex flex-wrap gap-2">
        {entries.map((entry, index) => <Button key={entry.id} type="button" variant={entry.id === activeId ? 'selected' : 'outline'}
          disabled={(leave.pending || (!showResult && navigationLocked)) && entry.id !== activeId} aria-pressed={entry.id === activeId}
          onClick={() => { if (entry.id !== activeId && retainCurrent()) { setActiveId(entry.id); setLocked(false); whenIdle(() => saveEntries(entriesRef.current)); } }}>
          工单 {index + 1}{isComplete(entry) ? '（已完成）' : entry.created ? '（已保存）' : ''}
        </Button>)}
        </nav>
        {entries.length > 1 ? <span className="text-sm text-muted-foreground">已完成 {entries.filter(isComplete).length} / {entries.length} 张</span> : null}
      </div>
      {entries.some((entry) => entry.id === keptOrdinary?.id && !entry.created) ? <p role="status" className="text-sm text-muted-foreground">样品工单 {keptOrdinary?.orderNo} 已保存。普通单里没上传的设计文件和填写的内容已保留，可以继续建单。</p> : null}
      {storageError ? <p role="alert" className="text-sm text-destructive">本次批量列表未能保存，请完成当前操作后再关闭页面。</p> : null}
      {entries.length >= MAX_BATCH_ORDERS ? <p role="status" className="text-sm text-muted-foreground">本批已达 {MAX_BATCH_ORDERS} 张，全部保存后可开始新一批。</p> : null}
      {canStartNextBatch && entries.some((entry) => !entry.done) ? <p className="text-sm text-muted-foreground">工单均已保存，未完成的上传或提交可从工单详情继续。</p> : null}
      {remainingDrafts > 0 ? <p role="status" className="text-sm text-muted-foreground">本机还有 {remainingDrafts} 张草稿未列出，完成本批后再次打开新建工单可继续恢复。</p> : null}
    </section>
    {showResult && active.created ? <OrderCreationResult created={active.created} done={Boolean(active.done)} localDraft={Boolean(active.localDraft)}
      href={resultHref} pending={leave.pending} onNavigate={leave.guard(resultHref)}
      onCreateFromDraft={() => settleLocalDraft(active, true)} onClearDraft={() => settleLocalDraft(active, false)} /> : null}
    <div ref={setSlot} className="min-w-0" data-slot="order-creation-active-form" />
    {liveEntries.map((entry) => <KeptAliveOrderForm key={entry.id} id={entry.id} slot={slot} active={formVisible && entry.id === activeId}
      snapshot={snapshots[entry.id]} render={(active, initialEditor) => <OrderForm {...props}
        draftEntryId={entry.primary ? undefined : entry.id}
        workbenchTransferId={entry.primary ? props.workbenchTransferId : undefined}
        submissionId={entry.id} initialEditor={initialEditor} registerEditor={registerEditor} active={active}
        lifecycle={{ submissionId: entry.id, retainResult: entries.length > 1, onCreated: (result) => created(entry.id, result),
          onSaveAsNew: () => saveAsNew(entry.id), onCompleted: (result) => completed(entry.id, result), onBusyChange: (busy) => { if (entry.id === activeId) setSampleBusy(busy); } }} />} />)}
  </div></leave.Provider>;
}

/**
 * 常驻宿主：节点随组件创建一次，只在 active 时挂进工作台的表单槽，否则脱离文档保活。
 * initialEditor 在首次挂载时冻结——OrderForm 只在挂载时读它，之后的快照不回灌存活实例。
 */
function KeptAliveOrderForm({ id, slot, active, snapshot, render }: {
  id: string; slot: HTMLElement | null; active: boolean; snapshot?: OrderEditorSnapshot;
  render: (active: boolean, initialEditor?: OrderEditorSnapshot) => ReactNode;
}) {
  const [node] = useState(() => {
    const element = document.createElement('div');
    element.className = 'min-w-0';
    element.dataset.orderFormHost = id;
    return element;
  });
  const [initialEditor] = useState(snapshot);
  useEffect(() => holdOrderDraft(id), [id]);
  useLayoutEffect(() => {
    if (!active || !slot) return;
    slot.append(node);
    return () => node.remove();
  }, [active, node, slot]);
  return createPortal(render(active, initialEditor), node);
}

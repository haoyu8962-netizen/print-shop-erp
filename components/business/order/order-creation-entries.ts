import { findCreatedOrdersAction } from '@/actions/order';
import type { OrderCreatedEntry } from './order-creation-editor';
import { heldOrderDrafts } from './order-draft-locks';
import { listOrderDrafts, moveSharedOrderDraft, orderDraftKey, readOrderDraft } from './order-draft-store';

export type OrderCreationEntry = {
  id: string;
  /** 使用报价带入的草稿位置，或旧版每个账号唯一的草稿位置。 */
  primary?: boolean;
  created?: OrderCreatedEntry;
  done?: boolean;
  recovered?: boolean;
  /** 工单已建好，但本机还留着建单时的草稿。 */
  localDraft?: boolean;
};
export const MAX_BATCH_ORDERS = 10;

type EntrySource = { account: Parameters<typeof orderDraftKey>[0]; transferId?: string };

export function entryDraftKey({ account, transferId }: EntrySource, entry: OrderCreationEntry): string {
  return orderDraftKey(account, entry.primary ? { transferId } : { entryId: entry.id });
}

function readSessionEntries(key: string): OrderCreationEntry[] | null {
  try {
    const data: unknown = JSON.parse(sessionStorage.getItem(key) ?? 'null');
    if (Array.isArray(data) && data.length > 0 && data.length <= MAX_BATCH_ORDERS && data.every((entry) =>
      entry && typeof entry.id === 'string' && /^[\da-f-]{36}$/i.test(entry.id) &&
      (!entry.created || (typeof entry.created.orderId === 'string' && typeof entry.created.orderNo === 'string' && ['draft', 'fees', 'submit'].includes(entry.created.intent))),
    ) && new Set(data.map((entry) => entry.id)).size === data.length) {
      return data.map((entry) => ({ ...entry, recovered: Boolean(entry.created) }));
    }
  } catch { /* The editor remains usable when session storage is unavailable. */ }
  return null;
}

/** 标签页没有自己的记录时，从本机草稿恢复；其他标签页正在填写的不重复打开。 */
async function readStoredEntries({ account, transferId }: EntrySource): Promise<{ entries: OrderCreationEntry[]; remaining: number }> {
  const newId = crypto.randomUUID();
  try {
    if (transferId) {
      const draft = readOrderDraft(localStorage, orderDraftKey(account, { transferId }), account.pricingScope);
      return { entries: [{ id: draft?.submissionId ?? newId, primary: true }], remaining: 0 };
    }
    try {
      moveSharedOrderDraft(localStorage, account, newId);
    } catch { /* 空间不足时留在原处，下面仍按旧位置恢复。 */ }
    const shared = readOrderDraft(localStorage, orderDraftKey(account), account.pricingScope);
    const held = await heldOrderDrafts();
    const drafts: OrderCreationEntry[] = listOrderDrafts(localStorage, account)
      .filter(({ id }) => !held.has(id)).map(({ id }) => ({ id }));
    if (shared) drafts.unshift({ id: shared.submissionId ?? newId, primary: true });
    if (drafts.length > 0) {
      return { entries: drafts.slice(-MAX_BATCH_ORDERS), remaining: Math.max(0, drafts.length - MAX_BATCH_ORDERS) };
    }
  } catch { /* 本机存储不可用时从空白工单开始。 */ }
  return { entries: [{ id: newId }], remaining: 0 };
}

/**
 * 没有草稿的空白工单换用新编号：原编号可能已在其他标签页建过工单。
 * 寄样和打样的内容存在会话记录里，编号保持不变。
 */
function refreshBlankEntry(entry: OrderCreationEntry, hasDraft: boolean): OrderCreationEntry {
  if (entry.primary || entry.created || hasDraft) return entry;
  try {
    const inUse = Object.keys(sessionStorage).some((key) => key.includes(`:batch:${entry.id}`));
    return inUse ? entry : { id: crypto.randomUUID() };
  } catch {
    return entry;
  }
}

/** 已请求过建单的草稿先核对是否已有工单，找到时直接给出原工单，不再重复建单。 */
async function matchCreatedOrders(entries: OrderCreationEntry[], startedIds: ReadonlySet<string>): Promise<OrderCreationEntry[]> {
  if (startedIds.size === 0) return entries;
  // 核对不到时照常恢复草稿；编号不变，再次保存仍只会得到原工单。
  const matches = await findCreatedOrdersAction([...startedIds]).catch(() => []);
  return entries.map((entry) => {
    const match = matches.find(({ submissionId }) => submissionId === entry.id);
    return match ? { ...entry, recovered: true, localDraft: true,
      created: { orderId: match.orderId, orderNo: match.orderNo, intent: 'draft' as const } } : entry;
  });
}

export async function restoreOrderEntries(sessionKey: string, source: EntrySource) {
  const session = readSessionEntries(sessionKey);
  const { entries, remaining } = session ? { entries: session, remaining: 0 } : await readStoredEntries(source);
  const startedIds = new Set<string>();
  const restored = entries.map((entry) => {
    let draft: ReturnType<typeof readOrderDraft> = null;
    try {
      draft = readOrderDraft(localStorage, entryDraftKey(source, entry), source.account.pricingScope);
    } catch {
      return entry;
    }
    if (entry.created) return { ...entry, localDraft: draft !== null };
    if (draft?.submissionStarted) startedIds.add(entry.id);
    return refreshBlankEntry(entry, draft !== null);
  });
  return { entries: await matchCreatedOrders(restored, startedIds), remaining };
}

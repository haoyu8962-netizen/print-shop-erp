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

function readTransferEntry({ account, transferId }: EntrySource): OrderCreationEntry {
  let id: string | undefined;
  try {
    id = readOrderDraft(localStorage, orderDraftKey(account, { transferId }), account.pricingScope)?.submissionId;
  } catch { /* 本机存储不可用时从空白工单开始。 */ }
  return { id: id ?? crypto.randomUUID(), primary: true };
}

/** 本机保存的草稿中，本标签页还没有、其他标签页也没有正在填写的部分。 */
async function readStoredEntries({ account }: EntrySource, session: readonly OrderCreationEntry[]): Promise<OrderCreationEntry[]> {
  const newId = crypto.randomUUID();
  try {
    const drafts: OrderCreationEntry[] = [];
    // 旧版会话记录仍指向账号共用的位置时不移动，由该工单自己读取。
    if (!session.some((entry) => entry.primary)) {
      try {
        moveSharedOrderDraft(localStorage, account, newId);
      } catch { /* 空间不足时留在原处，下面仍按旧位置恢复。 */ }
      const shared = readOrderDraft(localStorage, orderDraftKey(account), account.pricingScope);
      if (shared) drafts.push({ id: shared.submissionId ?? newId, primary: true });
    }
    const held = await heldOrderDrafts();
    drafts.push(...listOrderDrafts(localStorage, account).filter(({ id }) => !held.has(id)).map(({ id }) => ({ id })));
    return drafts.filter(({ id }) => !session.some((entry) => entry.id === id));
  } catch {
    return [];
  }
}

/** 寄样和打样的内容存在会话记录里，没有本机草稿也不算空白。 */
function hasSampleContent({ account: { scope } }: EntrySource, entry: OrderCreationEntry): boolean {
  const sampleScope = entry.primary ? scope : `${scope}:batch:${entry.id}`;
  return [`order-create-purpose:v1:${sampleScope}`, `workbench-sample:v1:order-create:${sampleScope}`]
    .some((key) => sessionStorage.getItem(key) !== null);
}

/**
 * 本标签页的工单排在前面，其他未完成的草稿按余下的位置接在后面，放不下时先恢复最近的。
 * 没有内容的空白工单，以及已经全部完成的一批，都让位给草稿。
 */
function mergeEntries(session: readonly OrderCreationEntry[], stored: readonly OrderCreationEntry[], isBlank: (entry: OrderCreationEntry) => boolean) {
  if (stored.length === 0) {
    // 原编号可能已在其他标签页建过工单，空白工单换用新编号。
    const entries = session.map((entry) => isBlank(entry) && !entry.primary ? { id: crypto.randomUUID() } : entry);
    return { entries: entries.length > 0 ? entries : [{ id: crypto.randomUUID() }], remaining: 0 };
  }
  const filled = session.filter((entry) => !isBlank(entry));
  const current = filled.every((entry) => entry.done) ? [] : filled;
  const remaining = Math.max(0, current.length + stored.length - MAX_BATCH_ORDERS);
  return { entries: [...current, ...stored.slice(remaining)], remaining };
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
  const readDraft = (entry: OrderCreationEntry) =>
    readOrderDraft(localStorage, entryDraftKey(source, entry), source.account.pricingScope);
  const isBlank = (entry: OrderCreationEntry) => {
    if (entry.created || entry.done) return false;
    try {
      return readDraft(entry) === null && !hasSampleContent(source, entry);
    } catch {
      return false;
    }
  };
  const session = readSessionEntries(sessionKey) ?? (source.transferId ? [readTransferEntry(source)] : []);
  const stored = source.transferId ? [] : await readStoredEntries(source, session);
  const { entries, remaining } = mergeEntries(session, stored, isBlank);
  const startedIds = new Set<string>();
  const restored = entries.map((entry) => {
    try {
      const draft = readDraft(entry);
      if (entry.created) return { ...entry, localDraft: draft !== null };
      if (draft?.submissionStarted) startedIds.add(entry.id);
    } catch { /* 本机存储不可用时保留原列表。 */ }
    return entry;
  });
  return { entries: await matchCreatedOrders(restored, startedIds), remaining };
}

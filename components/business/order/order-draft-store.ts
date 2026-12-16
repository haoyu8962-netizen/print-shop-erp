import {
  isOrderSubmissionId,
  localOrderFormDraftStorageKey,
  parseLocalOrderFormDraft,
  type LocalOrderFormDraft,
  type LocalOrderFormDraftPricingScope,
} from './order-form-local-draft';

type DraftReader = Pick<Storage, 'length' | 'key' | 'getItem'>;
type DraftAccount = { scope: string; pricingScope: LocalOrderFormDraftPricingScope };
type StoredOrderDraft = { id: string; draft: LocalOrderFormDraft };

/**
 * 每张待建工单单独保存草稿，编号就是建单编号。报价带入的工单按带入编号保存；
 * 两者都没有时是旧版每个账号唯一的位置。
 */
export function orderDraftKey(
  { scope, pricingScope }: DraftAccount,
  place: { entryId?: string; transferId?: string } = {},
): string {
  const external = pricingScope === 'external-sales';
  if (place.entryId) return localOrderFormDraftStorageKey(`${scope}:batch:${place.entryId}`, external);
  const base = localOrderFormDraftStorageKey(scope, external);
  return place.transferId ? `${base}:workbench:${place.transferId}` : base;
}

export function readOrderDraft(
  storage: Pick<Storage, 'getItem'>,
  key: string,
  pricingScope: LocalOrderFormDraftPricingScope,
): LocalOrderFormDraft | null {
  const raw = storage.getItem(key);
  return raw ? parseLocalOrderFormDraft(raw, pricingScope) : null;
}

const startedAt = (draft: LocalOrderFormDraft) => Date.parse(draft.startedAt ?? draft.savedAt);

/** 直接从已保存的草稿得出可恢复的工单，按开始填写的先后排列。 */
export function listOrderDrafts(storage: DraftReader, account: DraftAccount): StoredOrderDraft[] {
  const drafts: StoredOrderDraft[] = [];
  for (let index = 0; index < storage.length; index += 1) {
    const key = storage.key(index);
    const id = key?.match(/%3Abatch%3A([\da-f-]{36}):/i)?.[1];
    if (!key || !isOrderSubmissionId(id) || key !== orderDraftKey(account, { entryId: id })) continue;
    const draft = readOrderDraft(storage, key, account.pricingScope);
    if (draft) drafts.push({ id, draft });
  }
  return drafts.sort((left, right) => startedAt(left.draft) - startedAt(right.draft) || left.id.localeCompare(right.id));
}

/** 旧版每个账号只有一个草稿位置，移到单独的编号下，两个标签页不再共用。 */
export function moveSharedOrderDraft(storage: Storage, account: DraftAccount, newId: string): void {
  const shared = orderDraftKey(account);
  const raw = storage.getItem(shared);
  const draft = raw ? parseLocalOrderFormDraft(raw, account.pricingScope) : null;
  if (!raw || !draft) return;
  storage.setItem(orderDraftKey(account, { entryId: draft.submissionId ?? newId }), raw);
  storage.removeItem(shared);
}

export function hasOrderDraft(storage: DraftReader, account: DraftAccount): boolean {
  return readOrderDraft(storage, orderDraftKey(account), account.pricingScope) !== null
    || listOrderDrafts(storage, account).length > 0;
}

/** 只有保存时间不同不算改动。 */
export function sameOrderDraftContent(left: string | null, right: string | null): boolean {
  if (left === right) return true;
  if (!left || !right) return false;
  try {
    return JSON.stringify(JSON.parse(left).values) === JSON.stringify(JSON.parse(right).values);
  } catch {
    return false;
  }
}

/** 用已有草稿另建一张工单：内容不变，换成新的建单编号。 */
export function copyOrderDraft(raw: string, submissionId: string): string {
  return JSON.stringify({ ...JSON.parse(raw), submissionId, submissionStarted: undefined });
}

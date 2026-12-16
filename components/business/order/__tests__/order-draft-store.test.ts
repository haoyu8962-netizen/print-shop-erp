import { describe, expect, it } from 'vitest';
import { parseLocalOrderFormDraft, serializeLocalOrderFormDraft } from '../order-form-local-draft';
import {
  copyOrderDraft,
  hasOrderDraft,
  listOrderDrafts,
  moveSharedOrderDraft,
  orderDraftKey,
  readOrderDraft,
  sameOrderDraftContent,
} from '../order-draft-store';

const FIRST = '11111111-1111-4111-8111-111111111111';
const SECOND = '22222222-2222-4222-8222-222222222222';
const TRANSFER = '33333333-3333-4333-8333-333333333333';
const account = { scope: 'user-1:SALES', pricingScope: 'external-sales' as const };

function memoryStorage(): Storage {
  const data = new Map<string, string>();
  return {
    get length() { return data.size; },
    key: (index) => [...data.keys()][index] ?? null,
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => { data.set(key, value); },
    removeItem: (key) => { data.delete(key); },
    clear: () => data.clear(),
  };
}

function draft(customName: string, savedAt: string, submission = {}, pricingScope: 'external-sales' | 'internal' = 'external-sales') {
  return serializeLocalOrderFormDraft({
    customName,
    additionalShipments: [],
    packagingGroups: [],
    items: [{ pricingRoute: 'STOCK_BLANK', crafts: [], frontFoilColors: [], backFoilColors: [], foilColors: [], printColors: [], quantity: 100 }],
  }, pricingScope, new Date(savedAt), submission)!;
}

describe('每张待建工单单独保存的本机草稿', () => {
  it('按开始填写的先后列出本账号的草稿，其他账号、报价带入和损坏的内容不列出', () => {
    const storage = memoryStorage();
    storage.setItem(orderDraftKey(account, { entryId: SECOND }), draft('后填写', '2026-12-01T08:00:00Z', { startedAt: '2026-12-01T07:00:00Z' }));
    storage.setItem(orderDraftKey(account, { entryId: FIRST }), draft('先填写', '2026-12-01T09:00:00Z', { startedAt: '2026-12-01T06:00:00Z' }));
    storage.setItem(orderDraftKey({ ...account, scope: 'user-2:SALES' }, { entryId: TRANSFER }), draft('别人的', '2026-12-01T09:00:00Z'));
    storage.setItem(orderDraftKey({ ...account, pricingScope: 'internal' }, { entryId: TRANSFER }), draft('另一身份', '2026-12-01T09:00:00Z', {}, 'internal'));
    storage.setItem(orderDraftKey(account, { transferId: TRANSFER }), draft('报价带入', '2026-12-01T09:00:00Z'));
    storage.setItem(orderDraftKey(account, { entryId: TRANSFER }), '损坏');
    expect(listOrderDrafts(storage, account).map(({ id }) => id)).toEqual([FIRST, SECOND]);
    expect(hasOrderDraft(storage, account)).toBe(true);
    expect(hasOrderDraft(storage, { ...account, scope: 'user-3:SALES' })).toBe(false);
  });

  it('旧位置的草稿移到单独编号下；已有建单编号的沿用原编号', () => {
    for (const [submission, expected] of [[{}, SECOND], [{ submissionId: FIRST }, FIRST]] as const) {
      const storage = memoryStorage();
      const raw = draft('旧草稿', '2026-12-01T08:00:00Z', submission);
      storage.setItem(orderDraftKey(account), raw);
      expect(hasOrderDraft(storage, account)).toBe(true);
      moveSharedOrderDraft(storage, account, SECOND);
      expect(storage.getItem(orderDraftKey(account))).toBeNull();
      expect(storage.getItem(orderDraftKey(account, { entryId: expected }))).toBe(raw);
    }
  });

  it('旧位置没有草稿或无法读取时保持原样', () => {
    const storage = memoryStorage();
    moveSharedOrderDraft(storage, account, SECOND);
    expect(storage).toHaveLength(0);
    storage.setItem(orderDraftKey(account), '损坏');
    moveSharedOrderDraft(storage, account, SECOND);
    expect(storage.getItem(orderDraftKey(account))).toBe('损坏');
    expect(storage).toHaveLength(1);
  });

  it('建单编号和请求标记随草稿保存，另建工单时换新编号并去掉标记', () => {
    const raw = draft('待核对', '2026-12-01T08:00:00Z', { submissionId: FIRST, submissionStarted: true, startedAt: '2026-12-01T07:00:00Z' });
    expect(parseLocalOrderFormDraft(raw, 'external-sales')).toMatchObject({
      submissionId: FIRST, submissionStarted: true, startedAt: '2026-12-01T07:00:00Z', values: { customName: '待核对' },
    });
    const copy = parseLocalOrderFormDraft(copyOrderDraft(raw, SECOND), 'external-sales');
    expect(copy).toMatchObject({ submissionId: SECOND, values: { customName: '待核对' } });
    expect(copy).not.toHaveProperty('submissionStarted');
  });

  it('忽略格式不对的建单编号和时间，内容照常恢复', () => {
    const raw = JSON.stringify({ ...JSON.parse(draft('可恢复', '2026-12-01T08:00:00Z')), submissionId: 'x', submissionStarted: 'yes', startedAt: '昨天' });
    const storage = memoryStorage();
    storage.setItem(orderDraftKey(account), raw);
    const restored = readOrderDraft(storage, orderDraftKey(account), 'external-sales');
    expect(restored?.values.customName).toBe('可恢复');
    for (const key of ['submissionId', 'submissionStarted', 'startedAt']) expect(restored).not.toHaveProperty(key);
  });

  it('只有保存时间不同不算改动', () => {
    const saved = draft('同一内容', '2026-12-01T08:00:00Z');
    expect(sameOrderDraftContent(saved, draft('同一内容', '2026-12-01T09:00:00Z'))).toBe(true);
    expect(sameOrderDraftContent(saved, draft('改过', '2026-12-01T08:00:00Z'))).toBe(false);
    expect(sameOrderDraftContent(saved, null)).toBe(false);
    expect(sameOrderDraftContent(null, null)).toBe(true);
    expect(sameOrderDraftContent(saved, '损坏')).toBe(false);
  });
});

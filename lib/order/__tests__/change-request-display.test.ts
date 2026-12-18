import { describe, expect, it } from 'vitest';
import { collectPackagingChanges, groupPackagingChangeTexts, itemPackagingChangeText, packagingCountSummaries, proposedPackText, readPackagingChanges } from '../change-request-display';

const group = (id: string, sequence: number, mode: 'SINGLE_STYLE' | 'BOX_RED_CARD' | 'UNPACKED', actualBagCount: number, lines: [string, number][]) => ({
  id, sequence, mode, actualBagCount, lines: lines.map(([orderItemId, unitsPerBag]) => ({ orderItemId, unitsPerBag })),
});

describe('工单申请的包装变化', () => {
  it('分别记录每款每袋（盒）数量和每组袋（盒）数', () => {
    const packaging = collectPackagingChanges(
      [group('g1', 1, 'SINGLE_STYLE', 1000, [['a', 10]]), group('g2', 2, 'BOX_RED_CARD', 20, [['b', 50]]), group('g3', 3, 'UNPACKED', 0, [])],
      new Map([['a', 5], ['b', 50]]), new Map<string, number | null>([['g1', 2000], ['g2', 40], ['g3', 0]]),
    );
    expect(packaging).toEqual({
      items: [{ itemId: 'a', mode: 'SINGLE_STYLE', before: 10, after: 5 }],
      groups: [{ groupId: 'g1', sequence: 1, mode: 'SINGLE_STYLE', before: 1000, after: 2000 }, { groupId: 'g2', sequence: 2, mode: 'BOX_RED_CARD', before: 20, after: 40 }],
    });
    expect(itemPackagingChangeText(packaging, 'a')).toEqual({ label: '每袋数量', before: '10 个', after: '5 个' });
    expect(itemPackagingChangeText(packaging, 'b')).toBeNull();
    expect(groupPackagingChangeTexts(packaging).map(({ label, before, after }) => [label, before, after]))
      .toEqual([['包装 1 · 袋数', '1,000 袋', '2,000 袋'], ['包装 2 · 盒数', '20 盒', '40 盒']]);
    expect(packagingCountSummaries({ packaging })).toEqual(['包装 1 · 袋数 1,000 袋 → 2,000 袋', '包装 2 · 盒数 20 盒 → 40 盒']);
  });

  it('没有包装变化或未能算出袋数时不列出', () => {
    const groups = [group('g1', 1, 'SINGLE_STYLE', 100, [['a', 10]])];
    expect(collectPackagingChanges(groups, new Map(), new Map([['g1', 100]]))).toBeNull();
    expect(collectPackagingChanges(groups, new Map(), new Map([['g1', null]]))).toBeNull();
  });

  it('早期申请没有记录包装变化时，仍列出申请的每袋数量', () => {
    expect(proposedPackText({ items: [] }, { itemId: 'a', pack: 5 }, null)).toEqual({ label: '每袋数量', before: '未记录', after: '5 个' });
    expect(proposedPackText({ items: [] }, { itemId: 'a', pack: 5 }, 10)).toEqual({ label: '每袋数量', before: '10 个', after: '5 个' });
    expect(proposedPackText({ items: [] }, { itemId: 'a', pack: 5 }, 5)).toBeNull();
    expect(proposedPackText({ items: [] }, { itemId: 'a' }, 5)).toBeNull();
    expect(readPackagingChanges({ packaging: { items: 'x' } })).toBeNull();
    expect(readPackagingChanges(null)).toBeNull();
  });
});

import { describe, expect, it } from 'vitest';
import { blankPriceIdentity } from '@/lib/price/blank-price-identity';
import { orderItemPaperLabel, PAPER_DISPLAY_ORDER, paperDisplayLabel, paperDisplayRank, paperSearchValues } from '../paper-label';

// Display-only: persisted catalog facts keep their stored names; every render site
// must go through this so the create form, order detail, print view, export and
// worker task pages agree on the current name.
describe('paperDisplayLabel', () => {
  it('uses the current paper terminology and keeps any weight prefix', () => {
    expect(paperDisplayLabel('160g珠光艳闪')).toBe('160g艳红珠光纸');
    expect(paperDisplayLabel('160g珠光闪红')).toBe('160g暗红珠光纸');
    expect(paperDisplayLabel('珠光暗红')).toBe('暗红珠光纸');
    expect(paperDisplayLabel('230g金葱')).toBe('230g金葱纸');
    expect(paperDisplayLabel('180g红卡')).toBe('180g红卡纸');
    expect(paperDisplayLabel('160克冰白纸')).toBe('160克冰白珠光纸');
    // The kept legacy identity shows the owner's name; the stored text stays the pricing key.
    expect(paperDisplayLabel('160g杂色珠光')).toBe('160g杂色珠光纸');
    expect(paperDisplayLabel('杂色珠光 160g · 大号封')).toBe('杂色珠光纸 160g · 大号封');
    expect(paperDisplayLabel('160g杂色珠光 / 红卡')).toBe('160g杂色珠光纸 / 红卡纸');
  });

  it('款式纸张展示名加克重，名称已含同一克重时不重复', () => {
    expect(orderItemPaperLabel('160g珠光艳闪', 160)).toBe('160g艳红珠光纸');
    expect(orderItemPaperLabel('珠光艳闪', 160)).toBe('艳红珠光纸 160g');
    expect(orderItemPaperLabel('160g珠光艳闪', 180)).toBe('160g艳红珠光纸 180g');
    expect(orderItemPaperLabel('触感纸', null)).toBe('触感纸');
    expect(orderItemPaperLabel(null, 160)).toBeNull();
  });

  it.each([
    ['160克冰白纸', 160, '160克冰白珠光纸'],
    ['珠光艳闪 160gsm', 160, '艳红珠光纸 160gsm'],
    ['180.00GSM金葱', 180, '180.00GSM金葱纸'],
    ['红卡180.0克', 180, '红卡纸180.0克'],
    ['200 G金葱', 200, '200 G金葱纸'],
    ['200gCOATED', 200, '200gCOATED'],
    ['200克TBZ', 200, '200克TBZ'],
    ['160克冰白纸', 60, '160克冰白珠光纸 60g'],
    ['1600克红卡', 160, '1600克红卡纸 160g'],
    ['160.5g珠光艳闪', 160, '160.5g艳红珠光纸 160g'],
  ])('克重写成 g、gsm 或克都算同一克重：%s / %s', (name, weight, label) => {
    expect(orderItemPaperLabel(name, weight)).toBe(label);
  });

  it('is idempotent and leaves other papers and box names untouched', () => {
    for (const current of ['艳红珠光纸', '暗红珠光纸', '金葱纸', '红卡纸', '冰白珠光纸', '杂色珠光纸']) {
      expect(paperDisplayLabel(current)).toBe(current);
    }
    expect(paperDisplayLabel('200g艳闪')).toBe('200g艳闪');
    expect(paperDisplayLabel('160g杂色珠光纸')).toBe('160g杂色珠光纸');
    expect(paperDisplayLabel('200g触感纸')).toBe('200g触感纸');
    expect(paperDisplayLabel('红卡盒子 230g')).toBe('红卡盒子 230g');
  });

  it('renames every paper inside a combined label', () => {
    expect(paperDisplayLabel('230g 金葱/红卡')).toBe('230g 金葱纸/红卡纸');
    expect(paperDisplayLabel('160g艳闪 / 红卡')).toBe('160g艳闪 / 红卡纸');
  });
});

describe('paperDisplayRank', () => {
  it('follows the owner order and puts unlisted papers last', () => {
    expect(PAPER_DISPLAY_ORDER.slice(0, 5)).toEqual(['艳红珠光纸', '暗红珠光纸', '触感纸', '金葱纸', '红卡纸']);
    expect(PAPER_DISPLAY_ORDER.slice(-2)).toEqual(['冰白珠光纸', '铜版纸']);
    expect(paperDisplayRank('艳红珠光纸')).toBe(0);
    expect(paperDisplayRank('杂色珠光纸')).toBeLessThan(paperDisplayRank('冰白珠光纸'));
    expect(paperDisplayRank('莱尼纹')).toBe(PAPER_DISPLAY_ORDER.length);
    expect(paperDisplayRank('双铜纸')).toBe(PAPER_DISPLAY_ORDER.length);
  });
});

describe('paperSearchValues', () => {
  it('adds the stored spellings for text typed as displayed', () => {
    expect(paperSearchValues('160g艳红珠光纸')).toEqual(['160g艳红珠光纸', '160g珠光艳闪']);
    expect(paperSearchValues('暗红珠光纸')).toEqual(['暗红珠光纸', '珠光闪红', '珠光暗红']);
    expect(paperSearchValues('金葱纸')).toEqual(['金葱纸', '金葱']);
    expect(paperSearchValues('冰白珠光纸')).toEqual(['冰白珠光纸', '冰白纸']);
    expect(paperSearchValues('160g杂色珠光纸')).toEqual(['160g杂色珠光纸', '160g杂色珠光']);
  });

  it('keeps stored text and names without a renamed term as the only term', () => {
    expect(paperSearchValues('珠光艳闪')).toEqual(['珠光艳闪']);
    expect(paperSearchValues('触感纸')).toEqual(['触感纸']);
    expect(paperSearchValues('160g')).toEqual(['160g']);
  });

  // F186: users type part of what the screen shows; stored names differ in the middle.
  it('reaches the stored spellings from a fragment of a displayed name', () => {
    expect(paperSearchValues('艳红')).toEqual(['艳红', '珠光艳闪']);
    // 珠光暗红 already contains 暗红, so only 珠光闪红 is added.
    expect(paperSearchValues('暗红')).toEqual(['暗红', '珠光闪红']);
    expect(paperSearchValues('红珠光')).toEqual(['红珠光', '珠光闪红', '珠光暗红', '珠光艳闪']);
    // 冰白纸 shows as 冰白珠光纸; the other stored names already contain 珠光.
    expect(paperSearchValues('珠光')).toEqual(['珠光', '冰白纸']);
    expect(paperSearchValues('红')).toEqual(['红', '珠光艳闪']);
  });

  it('reaches the stored spellings when the text runs into or out of a displayed name', () => {
    expect(paperSearchValues('160g艳红')).toEqual(['160g艳红', '160g珠光艳闪']);
    expect(paperSearchValues('160g暗红珠光')).toEqual(['160g暗红珠光', '160g珠光闪红', '160g珠光暗红']);
    expect(paperSearchValues('光纸')).toContain('冰白纸');
  });
});

// Both stored spellings display as 杂色珠光纸, but they must stay separate pricing
// identities: folding them would give two published rules the same key and every
// quote would fail with DUPLICATE_RULE. Merge in display only.
it('keeps 160g杂色珠光 and 160g杂色珠光纸 as distinct pricing identities', () => {
  const kept = blankPriceIdentity({ paperType: '160g杂色珠光', paperWeightGsm: 160, specification: '大号封' });
  const retired = blankPriceIdentity({ paperType: '160g杂色珠光纸', paperWeightGsm: 160, specification: '大号封' });
  expect(kept?.key).toBeTruthy();
  expect(retired?.key).toBeTruthy();
  expect(kept!.key).not.toBe(retired!.key);
  expect(paperDisplayLabel(kept!.paperLabel)).toBe(paperDisplayLabel(retired!.paperLabel));
});

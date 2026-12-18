import { expect, it } from 'vitest';
import { catalogPaperPricingFacts, isManualCatalogPaperWeight } from '../catalog-paper-identity';
import { catalogPaperPricingFacts as compatibilityExport } from '../create-order-quote-facts-adapter';

it('keeps the original export callable by maintenance scripts and existing consumers', () => {
  expect(compatibilityExport).toBe(catalogPaperPricingFacts);
});

it.each([
  [{ name: '红卡', specification: '160g' }, [{ paperType: '红卡', paperWeightGsm: 160 }]],
  [{ name: '160g 红卡 / 160g 冰白纸', specification: '160g红卡 ／ 160g珠光纸' }, [
    { paperType: '红卡', paperWeightGsm: 160 }, { paperType: '冰白纸', paperWeightGsm: 160 },
    { paperType: '珠光纸', paperWeightGsm: 160 },
  ]],
  [{ name: '180g红卡', specification: '160g' }, []],
  [{ name: '验收纸张', specification: null }, []],
  [{ name: '160g红卡', specification: null }, [{ paperType: '红卡', paperWeightGsm: 160 }]],
  [{ name: '160g纸X', specification: '160g纸×' }, [{ paperType: '纸×', paperWeightGsm: 160 }]],
])('preserves name/specification splitting, weight precedence and normalized deduplication: %j', (paper, expected) => {
  expect(catalogPaperPricingFacts(paper)).toEqual(expected);
});

it.each([
  ['目录没有这个克重', '红卡', 175, true],
  ['目录已有这个克重', '红卡', 160, false],
  ['克重已停用', '红卡', 180, false],
  ['克重缺货', '红卡', 230, false],
  ['纸名不在目录', '客供云纹纸', 175, false],
  ['纸名只剩停用纸张', '金葱', 175, false],
])('手填克重只在纸名在售、克重不在目录时转人工核价：%s', (_label, paperType, paperWeightGsm, expected) => {
  const papers = [
    { name: '160g红卡', specification: null, isActive: true, outOfStock: false },
    { name: '180g红卡', specification: null, isActive: false, outOfStock: false },
    { name: '红卡', specification: '230g', isActive: true, outOfStock: true },
    { name: '230g金葱', specification: null, isActive: false, outOfStock: false },
  ];
  expect(isManualCatalogPaperWeight(papers, { paperType, paperWeightGsm })).toBe(expected);
});

it.each([
  '160g A4', '160g A 4', '160 g a3', '160克 B5', 'A4', '160g 787×1092mm', '160g 787*1092', '160g 78.7cm×109.2cm', '160g A4 210×297mm', '160g 12cm', '160g 120毫米',
])('规格 %s 只写尺寸，仍然只表示名称中的一种纸张', (specification) => {
  expect(catalogPaperPricingFacts({ name: '160g红卡', specification })).toEqual([{ paperType: '红卡', paperWeightGsm: 160 }]);
});

it.each([
  'A4 160g', 'a3 160 克', '787×1092mm 160g', '787*1092 160g', '787 × 1092 毫米 160g', '12cm 160g', '787×1092mm160g',
  '787×1092mm 160g A4', '160g 787×1092mm A4', 'A4，160g', 'A4/160g', '160g（A4）', 'A4 / 160g', 'A4 160gsm', '160g/㎡ A4', 'A4 160g/m²',
])('规格 %s 的克重和尺寸不论先后，仍然只表示名称中的一种纸张', (specification) => {
  expect(catalogPaperPricingFacts({ name: '160g红卡', specification })).toEqual([{ paperType: '红卡', paperWeightGsm: 160 }]);
  expect(catalogPaperPricingFacts({ name: '红卡', specification })).toEqual([{ paperType: '红卡', paperWeightGsm: 160 }]);
});

it.each([
  '160g 红色', '160g A4红卡纸', '160g B类纸', '红色 160g', 'A4 160g 珠光', 'A4珠光 160g', '787×1092mm 160g 珠光', '160g X', 'A4 160g 180g',
])('规格 %s 含有其他文字，仍按另一种纸张核对', (specification) => {
  expect(catalogPaperPricingFacts({ name: '160g红卡', specification })).toHaveLength(2);
});

it('纸张名称本身像尺寸时仍按名称识别', () => {
  expect(catalogPaperPricingFacts({ name: '160g A4', specification: '160g' })).toEqual([{ paperType: 'A4', paperWeightGsm: 160 }]);
});

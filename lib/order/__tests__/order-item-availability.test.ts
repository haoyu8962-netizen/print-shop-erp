import { describe, expect, it } from 'vitest';
import { OrderItemPricingRoute, ProductCategory } from '@/generated/prisma/enums';
import { orderItemFieldOptions } from '@/components/business/order/order-item-field-options';
import type { CreateOrderInput } from '@/lib/auth/schemas';
import type { ExternalCreateOrderOptions } from '@/lib/order/create-order-options';
import { WORKBENCH_CATALOG, WORKBENCH_CRAFTS } from '@/lib/workbench/__tests__/item-fixtures';
import { selectOrderItem, updateDesignSelection } from '../design-selection';
import { unavailableOrderItemSelections } from '../order-item-availability';
import { createExternalOrderItem, normalizeExternalOrderItem, withGeneratedStyleName } from '../order-item-configuration';
import type { OrderItemSelectionChange } from '../order-item-selection';

type Item = CreateOrderInput['items'][number];
const LARGE = '大号封90×165';
const MEDIUM = '中号封80×115';
const { STOCK_BLANK, CUSTOM_SINGLE_FLAT_FOIL, COLOR_PRINT } = OrderItemPricingRoute;

function catalogOf(
  papers: { name: string; weight: number; specifications?: string[]; outOfStock?: boolean }[],
  customSpecifications = [LARGE, MEDIUM],
): ExternalCreateOrderOptions {
  const id = (paper: { name: string; weight: number }) => `${paper.name}-${paper.weight}`;
  return {
    ...WORKBENCH_CATALOG,
    products: [
      ...papers.flatMap((paper) => (paper.specifications ?? [LARGE, MEDIUM]).flatMap((specification) => [
        { ...WORKBENCH_CATALOG.products[0]!, selectionKey: `${id(paper)}:${specification}`, specification,
          paperType: `${paper.weight}g${paper.name}`, paperMaterialId: id(paper), weight: paper.weight },
        { ...WORKBENCH_CATALOG.products[2]!, id: `color-${id(paper)}-${specification}`, category: ProductCategory.COLOR_PRINT,
          specification, paperType: `${paper.weight}g${paper.name}`, paperMaterialId: id(paper), weight: paper.weight },
      ])),
      ...customSpecifications.map((specification) => ({ ...WORKBENCH_CATALOG.products[1]!, id: `custom-${specification}`, specification })),
    ],
    papers: papers.map((paper) => ({ ...WORKBENCH_CATALOG.papers[0]!, id: id(paper), name: `${paper.weight}g${paper.name}`,
      specification: `${paper.weight}g`, weight: paper.weight, outOfStock: paper.outOfStock === true })),
  };
}

const full = catalogOf([
  { name: '珠光艳闪', weight: 160 }, { name: '金葱', weight: 230 }, { name: '红卡', weight: 160 }, { name: '红卡', weight: 230 },
]);

function draft(overrides: Partial<Item>): Item {
  return { ...normalizeExternalOrderItem({
    item: { ...createExternalOrderItem(WORKBENCH_CRAFTS, full.products, full.papers, '亚金'), ...overrides },
    crafts: WORKBENCH_CRAFTS, products: full.products, paperMaterials: full.papers, preserveName: true,
  }), name: '福字款' };
}

function refresh(item: Item, options: ExternalCreateOrderOptions) {
  return normalizeExternalOrderItem({ item, crafts: WORKBENCH_CRAFTS, products: options.products, paperMaterials: options.papers,
    preserveCustomSize: true, preserveName: true, keepUnavailable: true });
}

function issues(item: Item, options: ExternalCreateOrderOptions) {
  return unavailableOrderItemSelections(item, options.products, options.papers);
}

describe('已选材料与规格的供应情况', () => {
  it.each([STOCK_BLANK, CUSTOM_SINGLE_FLAT_FOIL, COLOR_PRINT])('%s 的纸张、克重和规格都在售时没有提示', (pricingRoute) => {
    const item = draft({ pricingRoute, paperType: '230g金葱', paperWeightGsm: 230, specification: MEDIUM });
    expect(issues(item, full)).toEqual([]);
    expect(refresh(item, full)).toEqual(item);
  });

  it.each([STOCK_BLANK, CUSTOM_SINGLE_FLAT_FOIL, COLOR_PRINT])('%s 的纸张停用或缺货时保留原选择并提示重选纸张', (pricingRoute) => {
    const item = draft({ pricingRoute, paperType: '230g金葱', paperWeightGsm: 230, specification: MEDIUM });
    const others = [{ name: '珠光艳闪', weight: 160 }, { name: '红卡', weight: 160 }];
    for (const options of [catalogOf(others), catalogOf([...others, { name: '金葱', weight: 230, outOfStock: true }])]) {
      expect(issues(item, options)).toEqual([{ field: 'paper', message: '金葱纸 230g 已停用或缺货，请重新选择纸张' }]);
      expect(refresh(item, options)).toEqual(item);
    }
  });

  it('只有当前克重停用时提示重选克重，纸张仍显示为已选', () => {
    const item = draft({ paperType: '230g红卡', paperWeightGsm: 230, specification: MEDIUM });
    const options = catalogOf([{ name: '珠光艳闪', weight: 160 }, { name: '红卡', weight: 160 }]);
    expect(issues(item, options)).toEqual([{ field: 'weight', message: '红卡纸 230g 已停用或缺货，请重新选择克重' }]);
    expect(refresh(item, options)).toEqual(item);
    const fields = orderItemFieldOptions(item, options.products, options);
    expect(fields.activeExternalPaper?.key).toBe('红卡');
    expect(fields.externalWeightOptions).toEqual([{ value: 160, disabled: false }]);
  });

  it('纸张不再供应当前规格时可以重选纸张或规格', () => {
    const item = draft({ paperType: '230g金葱', paperWeightGsm: 230, specification: MEDIUM });
    const options = catalogOf([{ name: '珠光艳闪', weight: 160 }, { name: '金葱', weight: 230, specifications: [LARGE] }]);
    expect(issues(item, options)).toEqual([{ field: 'paper', message: `金葱纸不再供应「${MEDIUM}」，请重新选择纸张或规格` }]);
    expect(refresh(item, options)).toEqual(item);
  });

  it('规格停用时保留原规格，纸张仍可选择', () => {
    const item = draft({ pricingRoute: CUSTOM_SINGLE_FLAT_FOIL, paperType: '230g金葱', paperWeightGsm: 230, specification: MEDIUM });
    const options = catalogOf([{ name: '珠光艳闪', weight: 160, specifications: [LARGE] }, { name: '金葱', weight: 230, specifications: [LARGE] }], [LARGE]);
    expect(issues(item, options)).toEqual([{ field: 'specification', message: `规格「${MEDIUM}」已停用或缺货，请重新选择规格` }]);
    expect(refresh(item, options)).toEqual(item);
    expect(orderItemFieldOptions(item, options.products, options).externalPaperOptions.every((paper) => !paper.disabled)).toBe(true);
  });

  it('尚未选择的材料不提示，并补上默认值', () => {
    const blank = draft({ paperType: null, paperWeightGsm: null, specification: null });
    const item = { ...blank, paperType: null, paperWeightGsm: null, specification: null };
    expect(issues(item, full)).toEqual([]);
    expect(refresh(item, full)).toMatchObject({ paperType: '160g珠光艳闪', paperWeightGsm: 160, specification: LARGE });
  });

  it.each([STOCK_BLANK, CUSTOM_SINGLE_FLAT_FOIL, COLOR_PRINT])('%s 的纸张与规格都停用后，选一种在售纸张即可恢复', (pricingRoute) => {
    const item = draft({ pricingRoute, paperType: '230g金葱', paperWeightGsm: 230, specification: MEDIUM });
    const options = catalogOf([{ name: '珠光艳闪', weight: 160, specifications: [LARGE] }, { name: '红卡', weight: 160, specifications: [LARGE] }], [LARGE]);
    expect(issues(item, options).map((issue) => issue.field)).toEqual(['paper', 'specification']);
    const fields = orderItemFieldOptions(item, options.products, options);
    expect(fields.externalPaperOptions.find((paper) => paper.value === '红卡')?.disabled).toBe(false);
    const result = updateDesignSelection({ items: [item], index: 0, change: { type: 'paper', value: '红卡' },
      catalog: { crafts: WORKBENCH_CRAFTS, products: options.products, options } });
    if (result.status !== 'updated') throw new Error(JSON.stringify(result));
    expect(result.items[0]!.item).toMatchObject({ paperType: '160g红卡', paperWeightGsm: 160, specification: LARGE });
    expect(issues(result.items[0]!.item, options)).toEqual([]);
  });

  it('调整烫金颜色或工艺不连带更换停用的纸张', () => {
    const item = draft({ pricingRoute: CUSTOM_SINGLE_FLAT_FOIL, paperType: '230g金葱', paperWeightGsm: 230, specification: MEDIUM });
    const options = catalogOf([{ name: '珠光艳闪', weight: 160 }]);
    const changes: OrderItemSelectionChange[] = [
      { type: 'foil', front: ['亚金', '红色'], back: [] },
      { type: 'technique', value: 'RELIEF' },
    ];
    for (const change of changes) {
      const result = updateDesignSelection({ items: [item], index: 0, change,
        catalog: { crafts: WORKBENCH_CRAFTS, products: options.products, options } });
      if (result.status !== 'updated') throw new Error(JSON.stringify(result));
      expect(result.items[0]!.item).toMatchObject({
        paperType: '230g金葱', paperWeightGsm: 230, specification: MEDIUM, productId: item.productId,
      });
    }
  });

  it('工作台和打样按原纸张重新生成款名，改颜色不更换停用的纸张，重选纸张后款名随之更新', () => {
    const item = draft({ paperType: '230g金葱', paperWeightGsm: 230, specification: MEDIUM });
    const options = catalogOf([{ name: '珠光艳闪', weight: 160 }, { name: '红卡', weight: 160 }]);
    const choose = (current: Item, change: OrderItemSelectionChange) => selectOrderItem(
      current, change, { crafts: WORKBENCH_CRAFTS, products: options.products, options }, { generateName: true })!;
    const recolored = choose(item, { type: 'foil', front: ['红色'], back: [] });
    expect(recolored).toMatchObject({ paperType: '230g金葱', paperWeightGsm: 230, specification: MEDIUM, frontFoilColors: ['红色'] });
    expect(recolored.name).toContain('金葱纸 230g');
    const replaced = choose(recolored, { type: 'paper', value: '红卡' });
    expect(replaced).toMatchObject({ paperType: '160g红卡', paperWeightGsm: 160, specification: MEDIUM, frontFoilColors: ['红色'] });
    expect(replaced.name).toContain('红卡纸 160g');
    expect(issues(replaced, options)).toEqual([]);
  });

  it('按颜色身份核对启用的烫金颜色，并指向需要重选的正面或反面', () => {
    const foilIssues = (item: Partial<Item>, names?: string[]) =>
      unavailableOrderItemSelections({ ...draft({}), ...item }, full.products, full.papers, names);
    const message = '烫金颜色「蓝金」已停用或不可选，请重新选择';
    const front = { frontFoilColors: ['哑金', '蓝色'], backFoilColors: [], foilColors: ['哑金', '蓝色'] };
    const back = { frontFoilColors: ['哑金'], backFoilColors: ['蓝色'], foilColors: ['哑金', '蓝色'] };
    expect(foilIssues(front, ['亚金'])).toEqual([{ field: 'foil-front', message }]);
    expect(foilIssues(back, ['亚金'])).toEqual([{ field: 'foil-back', message }]);
    expect(foilIssues({ ...back, frontFoilColors: ['蓝色'] }, ['亚金'])).toEqual([{ field: 'foil-front', message }]);
    expect(foilIssues(front, ['亚金', '蓝金'])).toEqual([]);
    expect(foilIssues(front)).toEqual([]);
    expect(foilIssues({ pricingRoute: COLOR_PRINT, frontFoilColors: [], backFoilColors: [], foilColors: ['无颜色（纯彩印）'] }, [])).toEqual([]);
  });

  it('颜色停用不影响更换颜色，重选后没有提示', () => {
    const item = draft({ frontFoilColors: ['蓝色'], backFoilColors: [], foilColors: ['蓝色'] });
    expect(refresh(item, full)).toMatchObject({ frontFoilColors: ['蓝色'], paperType: item.paperType });
    const result = updateDesignSelection({ items: [item], index: 0, change: { type: 'foil', front: ['红色'], back: [] },
      catalog: { crafts: WORKBENCH_CRAFTS, products: full.products, options: full } });
    if (result.status !== 'updated') throw new Error(JSON.stringify(result));
    expect(result.items[0]!.item).toMatchObject({ frontFoilColors: ['红色'], foilColors: ['红色'] });
    expect(unavailableOrderItemSelections(result.items[0]!.item, full.products, full.papers, ['红色'])).toEqual([]);
  });

  it('打样沿用停用纸张时，生成的款名仍是原纸张', () => {
    const item = draft({ paperType: '230g金葱', paperWeightGsm: 230, specification: MEDIUM });
    const options = catalogOf([{ name: '珠光艳闪', weight: 160 }]);
    expect(withGeneratedStyleName(item, WORKBENCH_CRAFTS, options.products, options.papers).name).toContain('金葱纸 230g');
  });
});

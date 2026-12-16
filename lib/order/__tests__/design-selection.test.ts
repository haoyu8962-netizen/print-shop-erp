import { describe, expect, it } from 'vitest';
import { OrderItemPricingRoute, ProductCategory } from '@/generated/prisma/enums';
import type { CreateOrderInput } from '@/lib/auth/schemas';
import type { ExternalCreateOrderOptions } from '@/lib/order/create-order-options';
import { createExternalOrderItem, normalizeExternalOrderItem } from '@/lib/order/order-item-configuration';
import { unavailableOrderItemSelections } from '@/lib/order/order-item-availability';
import type { OrderItemSelectionChange } from '@/lib/order/order-item-selection';
import { WORKBENCH_CATALOG, WORKBENCH_CRAFTS } from '@/lib/workbench/__tests__/item-fixtures';
import { designSelectionFacts, updateDesignSelection } from '../design-selection';

type Item = CreateOrderInput['items'][number];
const LARGE = '大号封90×165';
const MEDIUM = '中号封80×115';
const DESIGN = '11111111-1111-4111-8111-111111111111';

function stock(paper: string, weight: number, specification: string, outOfStock = false) {
  const id = `${paper}-${weight}${outOfStock ? '-out' : ''}`;
  return {
    product: { ...WORKBENCH_CATALOG.products[0]!, id: null, selectionKey: `${id}:${specification}`,
      category: ProductCategory.BLANK_STOCK, specification, paperType: `${weight}g${paper}`, paperMaterialId: id, weight },
    paper: { ...WORKBENCH_CATALOG.papers[0]!, id, name: `${weight}g${paper}`, specification: `${weight}g`, weight, outOfStock },
  };
}

function custom(specification: string) {
  return { ...WORKBENCH_CATALOG.products[1]!, id: `custom-${specification}`, specification };
}

function catalogOf(entries: ReturnType<typeof stock>[], extra: ExternalCreateOrderOptions['products'] = []) {
  const options: ExternalCreateOrderOptions = {
    ...WORKBENCH_CATALOG,
    products: [...entries.map((entry) => entry.product), ...extra],
    papers: [...new Map(entries.map((entry) => [entry.paper.id, entry.paper])).values()],
  };
  return { crafts: WORKBENCH_CRAFTS, products: options.products, options };
}

const catalog = catalogOf([
  stock('珠光艳闪', 160, LARGE), stock('珠光艳闪', 160, MEDIUM),
  stock('杂色珠光', 160, LARGE),
  stock('红卡', 160, LARGE), stock('红卡', 230, LARGE), stock('红卡', 230, MEDIUM), stock('红卡', 300, MEDIUM),
  stock('触感纸', 200, LARGE), stock('触感纸', 250, MEDIUM),
], [custom(LARGE), custom(MEDIUM), { ...WORKBENCH_CATALOG.products[2]!, specification: '大号88×165', paperType: '160g珠光艳闪' }]);

function line(specification: string, overrides: Partial<Item> = {}, source = catalog): Item {
  const item = createExternalOrderItem(source.crafts, source.products, source.options.papers, '亚金');
  return { ...normalizeExternalOrderItem({
    item: { ...item, specification, ...overrides }, crafts: source.crafts, products: source.products,
    paperMaterials: source.options.papers,
  }), name: '福字款', designGroupKey: DESIGN };
}

function choose(items: Item[], change: OrderItemSelectionChange, index = 0, source = catalog) {
  return updateDesignSelection({ items, index, change, catalog: source });
}

function facts(result: ReturnType<typeof choose>) {
  if (result.status !== 'updated') throw new Error(`选择未执行：${JSON.stringify(result)}`);
  return result.items.map(({ index, item }) => ({
    index, paper: item.paperType, weight: item.paperWeightGsm, specification: item.specification,
    size: [item.actualWidthMm, item.actualHeightMm],
  }));
}

describe('设计款共用的材料与工单类型', () => {
  it('新纸张不供应其中一个规格时整组不变，并说明是哪个规格', () => {
    const items = [line(LARGE), line(MEDIUM)];
    const before = structuredClone(items);
    for (const index of [0, 1]) {
      expect(choose(items, { type: 'paper', value: '杂色珠光' }, index)).toMatchObject({
        status: 'rejected', issue: { field: 'material', message: `「${MEDIUM}」没有所选纸张` },
      });
    }
    expect(items).toEqual(before);
  });

  it('新纸张供应全部规格时只更换材料，并选用共用的克重', () => {
    expect(facts(choose([line(LARGE), line(MEDIUM)], { type: 'paper', value: '红卡' }))).toEqual([
      { index: 0, paper: '230g红卡', weight: 230, specification: LARGE, size: [90, 165] },
      { index: 1, paper: '230g红卡', weight: 230, specification: MEDIUM, size: [80, 115] },
    ]);
  });

  it('各规格没有共用克重时不更换纸张', () => {
    expect(choose([line(LARGE), line(MEDIUM)], { type: 'paper', value: '触感纸' })).toMatchObject({
      status: 'rejected', issue: { field: 'material', message: '所选纸张没有各规格共用的克重' },
    });
  });

  it('缺货的规格视为不供应', () => {
    const source = catalogOf([
      stock('珠光艳闪', 160, LARGE), stock('珠光艳闪', 160, MEDIUM),
      stock('红卡', 160, LARGE), stock('红卡', 230, MEDIUM, true),
    ]);
    expect(choose([line(LARGE, {}, source), line(MEDIUM, {}, source)], { type: 'paper', value: '红卡' }, 0, source)).toMatchObject({
      status: 'rejected', issue: { message: `「${MEDIUM}」没有所选纸张` },
    });
  });

  it('克重只供应当前规格时整组不变；供应全部规格时一起更换', () => {
    const paper = { paperType: '230g红卡', paperWeightGsm: 230 };
    const items = [line(LARGE, paper), line(MEDIUM, paper)];
    expect(choose(items, { type: 'weight', value: 160 })).toMatchObject({
      status: 'rejected', issue: { field: 'material', message: `「${MEDIUM}」没有所选克重` },
    });
    expect(choose(items, { type: 'weight', value: 300 }, 1)).toMatchObject({
      status: 'rejected', issue: { message: `「${LARGE}」没有所选克重` },
    });
    expect(facts(choose(items, { type: 'weight', value: 230 })).map((item) => item.paper)).toEqual(['230g红卡', '230g红卡']);
  });

  it('更换工单类型保留每个规格；目标类型不提供时整组不变', () => {
    const items = [line(LARGE), line(MEDIUM)];
    expect(facts(choose(items, { type: 'route', value: OrderItemPricingRoute.CUSTOM_SINGLE_FLAT_FOIL }))).toEqual([
      { index: 0, paper: '160g珠光艳闪', weight: 160, specification: LARGE, size: [90, 165] },
      { index: 1, paper: '160g珠光艳闪', weight: 160, specification: MEDIUM, size: [80, 115] },
    ]);
    expect(choose(items, { type: 'route', value: OrderItemPricingRoute.COLOR_PRINT })).toMatchObject({
      status: 'rejected', issue: { field: 'route', message: `「${LARGE}」「${MEDIUM}」不能改为所选工单类型` },
    });
  });

  it('更换工单类型时默认纸张不供应全部规格，改用展示顺序中第一种共用纸张', () => {
    const source = catalogOf([
      stock('珠光艳闪', 160, LARGE), stock('红卡', 160, LARGE), stock('红卡', 160, MEDIUM),
    ], [custom(LARGE), custom(MEDIUM)]);
    const route = { pricingRoute: OrderItemPricingRoute.CUSTOM_SINGLE_FLAT_FOIL };
    const result = choose([line(LARGE, route, source), line(MEDIUM, route, source)],
      { type: 'route', value: OrderItemPricingRoute.STOCK_BLANK }, 0, source);
    expect(facts(result).map(({ paper, specification }) => [paper, specification])).toEqual([
      ['160g红卡', LARGE], ['160g红卡', MEDIUM],
    ]);
  });

  it('改过尺寸的规格不能随整组改为局部烫金，更换纸张时保留尺寸', () => {
    const route = { pricingRoute: OrderItemPricingRoute.CUSTOM_SINGLE_FLAT_FOIL };
    const items = [line(LARGE, { ...route, customSizeRequested: true, actualWidthMm: 88, actualHeightMm: 162 }), line(MEDIUM, route)];
    expect(choose(items, { type: 'route', value: OrderItemPricingRoute.STOCK_BLANK }, 1)).toMatchObject({
      status: 'rejected', issue: { field: 'route', message: `「${LARGE}（改尺寸）」不能改为所选工单类型` },
    });
    expect(facts(choose(items, { type: 'paper', value: '红卡' }, 1)).map((item) => item.size)).toEqual([[88, 162], [80, 115]]);
  });
});

describe('重选当前工单类型', () => {
  const route = { pricingRoute: OrderItemPricingRoute.CUSTOM_SINGLE_FLAT_FOIL };
  const resized = { ...route, customSizeRequested: true, actualWidthMm: 88, actualHeightMm: 162,
    frontFoilColors: ['亚金', '红色'], foilColors: ['亚金', '红色'] };
  const change = { type: 'route', value: OrderItemPricingRoute.CUSTOM_SINGLE_FLAT_FOIL } as const;

  it('单规格与多规格设计款都不改变尺寸、颜色和材料', () => {
    expect(choose([line(LARGE, resized)], change)).toEqual({ status: 'unchanged' });
    expect(choose([line(LARGE, resized), line(MEDIUM, route)], change, 1)).toEqual({ status: 'unchanged' });
  });

  it('原纸张已缺货时也不改用其他纸张或提示失败', () => {
    const source = catalogOf([stock('珠光艳闪', 160, LARGE, true), stock('珠光艳闪', 160, MEDIUM, true)], [custom(LARGE), custom(MEDIUM)]);
    expect(choose([line(LARGE, resized), line(MEDIUM, route)], change, 0, source)).toEqual({ status: 'unchanged' });
  });
});

describe('单个规格与独立设计款', () => {
  it('只有一个规格时，换纸仍可改用新纸张供应的规格', () => {
    expect(facts(choose([line(MEDIUM)], { type: 'paper', value: '杂色珠光' }))).toEqual([
      { index: 0, paper: '160g杂色珠光', weight: 160, specification: LARGE, size: [90, 165] },
    ]);
  });

  it('更换材料不影响其他设计款', () => {
    const other = { ...line(MEDIUM), designGroupKey: '22222222-2222-4222-8222-222222222222' };
    expect(facts(choose([line(LARGE), other], { type: 'paper', value: '杂色珠光' })).map((item) => item.index)).toEqual([0]);
  });

  it('规格只改当前行；重新匹配后的材料与其他规格不同则不执行', () => {
    const paper = { paperType: '160g红卡', paperWeightGsm: 160 };
    expect(choose([line(LARGE, paper), line(LARGE, paper)], { type: 'specification', value: MEDIUM }, 1)).toMatchObject({
      status: 'rejected', issue: { field: 'material' },
    });
    expect(facts(choose([line(LARGE), line(LARGE)], { type: 'specification', value: MEDIUM }, 1))).toEqual([
      { index: 1, paper: '160g珠光艳闪', weight: 160, specification: MEDIUM, size: [80, 115] },
    ]);
  });

  it('目录中没有的纸张不改变任何内容', () => {
    expect(choose([line(LARGE)], { type: 'paper', value: '不存在' })).toEqual({ status: 'unchanged' });
  });
});

describe('专版手填克重', () => {
  const route = { pricingRoute: OrderItemPricingRoute.CUSTOM_SINGLE_FLAT_FOIL };

  function chosen(items: Item[], change: OrderItemSelectionChange, index = 0, source = catalog): Item[] {
    const result = choose(items, change, index, source);
    if (result.status !== 'updated') throw new Error(`选择未执行：${JSON.stringify(result)}`);
    return items.map((item, member) => result.items.find((entry) => entry.index === member)?.item ?? item);
  }

  it('目录外克重保留填写的值，由设计款的全部规格共用', () => {
    for (const items of [[line(LARGE, route)], [line(LARGE, route), line(MEDIUM, route)]]) {
      for (const weight of [1, 175, 2001]) {
        expect(chosen(items, { type: 'weight', value: weight })).toEqual(items.map((item) => ({
          ...item, paperType: `${weight}g珠光艳闪`, paperWeightGsm: weight, manualPaperWeight: true,
        })));
      }
    }
  });

  it('调整颜色、工艺、规格和尺寸后仍保留，改选目录克重、纸张或工单类型后取消', () => {
    const manual = chosen([line(LARGE, route), line(MEDIUM, route)], { type: 'weight', value: 175 });
    const kept: OrderItemSelectionChange[] = [
      { type: 'foil', front: ['亚金', '红色'], back: [] }, { type: 'technique', value: 'RELIEF' },
      { type: 'specification', value: MEDIUM }, { type: 'customSize', value: true },
    ];
    for (const change of kept) {
      expect(chosen(manual, change).map((item) => [item.paperType, item.paperWeightGsm, item.manualPaperWeight]), change.type)
        .toEqual([['175g珠光艳闪', 175, true], ['175g珠光艳闪', 175, true]]);
    }
    const replaced: [OrderItemSelectionChange, string][] = [
      [{ type: 'weight', value: 160 }, '160g珠光艳闪'], [{ type: 'paper', value: '红卡' }, '160g红卡'],
      [{ type: 'route', value: OrderItemPricingRoute.STOCK_BLANK }, '160g珠光艳闪'],
    ];
    for (const [change, paperType] of replaced) {
      expect(chosen(manual, change).map((item) => [item.paperType, item.paperWeightGsm, item.manualPaperWeight]), change.type)
        .toEqual([[paperType, 160, undefined], [paperType, 160, undefined]]);
    }
  });

  it('目录克重缺货时保留填写的值并按缺货提示，不当作手填克重', () => {
    const source = catalogOf([
      stock('红卡', 160, LARGE), stock('红卡', 160, MEDIUM), stock('红卡', 230, LARGE, true), stock('红卡', 230, MEDIUM, true),
    ], [custom(LARGE), custom(MEDIUM)]);
    const items = chosen([line(LARGE, route, source), line(MEDIUM, route, source)], { type: 'weight', value: 230 }, 0, source);
    for (const item of items) {
      expect(item).toMatchObject({ paperType: '230g红卡', paperWeightGsm: 230, manualPaperWeight: undefined });
      expect(unavailableOrderItemSelections(item, source.products, source.options.papers))
        .toEqual([{ field: 'weight', message: '红卡纸 230g 已停用或缺货，请重新选择克重' }]);
    }
  });

  it('只有专版可以使用目录外克重', () => {
    expect(facts(choose([line(LARGE)], { type: 'weight', value: 175 }))).toMatchObject([{ paper: '160g珠光艳闪', weight: 160 }]);
    const copied = { ...line(LARGE), paperType: '175g珠光艳闪', paperWeightGsm: 175, manualPaperWeight: true };
    expect(unavailableOrderItemSelections(copied, catalog.products, catalog.options.papers))
      .toEqual([{ field: 'weight', message: '艳红珠光纸 175g 已停用或缺货，请重新选择克重' }]);
  });
});

it('提示只对应当时的规格与材料，移除规格或更换材料后不再适用', () => {
  const items = [line(LARGE), line(MEDIUM)];
  const facts = designSelectionFacts(items, 0);
  expect(designSelectionFacts(items, 1)).toBe(facts);
  expect(designSelectionFacts([{ ...items[0]!, quantity: 2000, name: '新名称' }, items[1]!], 0)).toBe(facts);
  expect(designSelectionFacts([items[0]!], 0)).not.toBe(facts);
  expect(designSelectionFacts([line(LARGE, { paperType: '230g红卡', paperWeightGsm: 230 }), items[1]!], 0)).not.toBe(facts);
});

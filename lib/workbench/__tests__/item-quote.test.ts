import { describe, expect, it, vi } from 'vitest';
import {
  OrderItemPricingRoute,
  OrderLamination,
} from '@/generated/prisma/enums';
import {
  createExternalOrderItem,
  normalizeExternalOrderItem,
} from '@/lib/order/order-item-configuration';
import { orderItemSelectionUpdate } from '@/lib/order/order-item-selection';
import { workbenchItemQuoteSchema } from '../item-quote';
import {
  matchWorkbenchTransferItem,
  readWorkbenchTransfer,
  saveWorkbenchTransfer,
  workbenchTransferKey,
} from '../order-transfer';
import {
  WORKBENCH_CATALOG as catalog,
  WORKBENCH_CRAFTS as crafts,
} from './item-fixtures';
function initial() {
  return createExternalOrderItem(
    crafts,
    catalog.products,
    catalog.papers,
    '亚金',
  );
}
function store() {
  const values = new Map<string, string>();
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => {
      values.set(key, value);
    },
  };
}
describe('shared order configuration', () => {
  it('彩印仅烫反面时保留反面颜色和叠加工艺', () => {
    const route = orderItemSelectionUpdate(initial(), { type: 'route', value: 'COLOR_PRINT' }, catalog.products, catalog)!;
    const print = normalizeExternalOrderItem({ ...route.options, item: route.item, crafts, products: catalog.products, paperMaterials: catalog.papers });
    const reverse = { ...print, frontFoilColors: [], backFoilColors: ['亚金'], hasLocalFoil: true };
    for (const mode of ['PARTIAL', 'FULL'] as const) {
      const selected = orderItemSelectionUpdate(reverse, { type: 'printFoil', value: mode }, catalog.products, catalog)!;
      const normalized = normalizeExternalOrderItem({ item: selected.item, crafts, products: catalog.products, paperMaterials: catalog.papers });
      expect(workbenchItemQuoteSchema.parse({ item: normalized }).item).toMatchObject({
        hasLocalFoil: mode === 'PARTIAL', frontFoilColors: [], backFoilColors: ['亚金'], foilTechnique: 'FLAT',
      });
    }
  });

  it('勾选改尺寸后，核价和带入建单的输入保留宽高与选择', () => {
    const route = orderItemSelectionUpdate(initial(), { type: 'route', value: 'CUSTOM_SINGLE_FLAT_FOIL' }, catalog.products, catalog)!;
    const full = normalizeExternalOrderItem({ ...route.options, item: route.item, crafts, products: catalog.products, paperMaterials: catalog.papers });
    const selected = orderItemSelectionUpdate(full, { type: 'customSize', value: true }, catalog.products, catalog)!.item;
    expect(workbenchItemQuoteSchema.parse({ item: selected }).item).toMatchObject({ customSizeRequested: true, actualWidthMm: null, actualHeightMm: null });
    const width = orderItemSelectionUpdate(selected, { type: 'dimension', field: 'actualWidthMm', value: 90.5 }, catalog.products, catalog)!.item;
    expect(workbenchItemQuoteSchema.safeParse({ item: width }).success).toBe(false);
    const both = orderItemSelectionUpdate(width, { type: 'dimension', field: 'actualHeightMm', value: 165 }, catalog.products, catalog)!.item;
    const normalized = normalizeExternalOrderItem({ item: both, crafts, products: catalog.products, paperMaterials: catalog.papers });
    expect(workbenchItemQuoteSchema.parse({ item: normalized }).item).toMatchObject({ customSizeRequested: true, actualWidthMm: 90.5, actualHeightMm: 165 });
    const standard = orderItemSelectionUpdate(normalized, { type: 'customSize', value: false }, catalog.products, catalog)!.item;
    expect(standard).toMatchObject({ customSizeRequested: false, actualWidthMm: 90, actualHeightMm: 165 });
  });

  it.each([
    OrderItemPricingRoute.STOCK_BLANK,
    OrderItemPricingRoute.CUSTOM_SINGLE_FLAT_FOIL,
    OrderItemPricingRoute.COLOR_PRINT,
  ])('重选当前工单类型 %s 没有变化，更换类型才清除改尺寸和其余颜色', (pricingRoute) => {
    const current = {
      ...initial(), pricingRoute, customSizeRequested: true, actualWidthMm: 88, actualHeightMm: 162,
      frontFoilColors: ['亚金', '红色'], foilColors: ['亚金', '红色'],
    };
    expect(orderItemSelectionUpdate(current, { type: 'route', value: pricingRoute }, catalog.products, catalog)).toBeNull();
    for (const value of Object.values(OrderItemPricingRoute).filter((route) => route !== pricingRoute)) {
      expect(orderItemSelectionUpdate(current, { type: 'route', value }, catalog.products, catalog)!.item).toMatchObject({
        pricingRoute: value, customSizeRequested: false,
        frontFoilColors: value === OrderItemPricingRoute.COLOR_PRINT ? [] : [catalog.foilColors[0]!.name],
      });
    }
  });

  it.each(['哑金', '浅金', '红金', '蓝金', '哑黑', '银色'])(
    'preserves the configured foil identity %s through normalization and quoting',
    (name) => {
      const item = createExternalOrderItem(
        crafts,
        catalog.products,
        catalog.papers,
        name,
      );
      const normalized = normalizeExternalOrderItem({
        item,
        crafts,
        products: catalog.products,
        paperMaterials: catalog.papers,
      });
      expect(normalized.frontFoilColors).toEqual([name]);
      expect(
        workbenchItemQuoteSchema.parse({ item: normalized }).item.foilColors,
      ).toEqual([name]);
    },
  );

  it.each(['COATED', 'TBZ', '铜版纸'])(
    'retains selected finishing for the %s catalog label',
    (name) => {
      const options = {
        ...catalog,
        papers: catalog.papers.map((paper) =>
          paper.id === 'coated' ? { ...paper, name } : paper,
        ),
        products: catalog.products.map((product) =>
          product.id === 'color'
            ? { ...product, paperType: `200g${name}` }
            : product,
        ),
      };
      const selected = orderItemSelectionUpdate(
        initial(),
        { type: 'route', value: OrderItemPricingRoute.COLOR_PRINT },
        options.products,
        options,
      )!;
      const item = normalizeExternalOrderItem({
        ...selected.options,
        item: selected.item,
        crafts,
        products: options.products,
        paperMaterials: options.papers,
      });
      expect(item.lamination).toBe(OrderLamination.MATTE);
      const finished = normalizeExternalOrderItem({
        item: { ...item, lamination: OrderLamination.SOFT_TOUCH },
        crafts,
        products: options.products,
        paperMaterials: options.papers,
      });
      expect(
        workbenchItemQuoteSchema.parse({ item: finished }).item.lamination,
      ).toBe(OrderLamination.SOFT_TOUCH);
    },
  );
  it('uses the same paper, weight and product identity and never prices an unavailable linked paper', () => {
    expect(initial()).toMatchObject({
      productId: null,
      paperType: '160g珠光艳闪',
      specification: '大号封90×165',
      paperWeightGsm: 160,
    });
    const unavailable = catalog.papers.map((p) => ({ ...p, outOfStock: true }));
    // 可售的空白封也没有产品编号，缺货时以没有选定纸张、克重和规格为准。
    expect(createExternalOrderItem(crafts, catalog.products, unavailable, '亚金'))
      .toMatchObject({ productId: null, paperType: null, paperWeightGsm: null, specification: null });
  });
  it('preserves lamination and distinguishes partial from full printed foil', () => {
    const route = orderItemSelectionUpdate(
      initial(),
      { type: 'route', value: OrderItemPricingRoute.COLOR_PRINT },
      catalog.products,
      catalog,
    )!;
    const printed = normalizeExternalOrderItem({
      ...route.options,
      item: route.item,
      crafts,
      products: catalog.products,
      paperMaterials: catalog.papers,
    });
    expect(printed.lamination).toBe(OrderLamination.MATTE);
    for (const value of ['PARTIAL', 'FULL'] as const) {
      const next = orderItemSelectionUpdate(
        printed,
        { type: 'printFoil', value },
        catalog.products,
        catalog,
      )!;
      const parsed = workbenchItemQuoteSchema.parse({
        item: normalizeExternalOrderItem({
          ...next.options,
          item: next.item,
          crafts,
          products: catalog.products,
          paperMaterials: catalog.papers,
        }),
      });
      expect(parsed.item.hasLocalFoil).toBe(value === 'PARTIAL');
      expect(parsed.item.lamination).toBe(OrderLamination.MATTE);
    }
  });
  it('非空白路线仍不任选重复产品，并保留显式选择', () => {
    const custom = catalog.products.find((product) => product.id === 'custom')!;
    const products = [custom, { ...custom, id: 'duplicate' }];
    const item = { ...initial(), pricingRoute: OrderItemPricingRoute.CUSTOM_SINGLE_FLAT_FOIL, productId: null };
    const duplicated = normalizeExternalOrderItem({ item, crafts, products, paperMaterials: catalog.papers });
    expect(duplicated.productId).toBeNull();
    expect(normalizeExternalOrderItem({ item: { ...duplicated, productId: 'duplicate' }, crafts, products, paperMaterials: catalog.papers }).productId).toBe('duplicate');
  });
  it.each([0, 1.5, -1, 10000000])(
    'rejects invalid quantity %s with the order schema',
    (quantity) => {
      expect(
        workbenchItemQuoteSchema.safeParse({ item: { ...initial(), quantity } })
          .success,
      ).toBe(false);
    },
  );
  it('rejects manual overrides and excludes every price from the request', () => {
    expect(
      workbenchItemQuoteSchema.safeParse({
        item: { ...initial(), manualQuoteReason: '绕过目录' },
      }).success,
    ).toBe(false);
    const parsed = workbenchItemQuoteSchema.parse({
      item: { ...initial(), unitPrice: '1', suggestedSubtotal: '1' },
      markup: 100,
      quoteToken: 'fake',
    });
    expect(parsed.item).not.toHaveProperty('unitPrice');
    expect(parsed.item).not.toHaveProperty('suggestedSubtotal');
    expect(parsed).not.toHaveProperty('quoteToken');
  });
});
describe('order transfer', () => {
  const blank = catalog.products.find((product) => product.id === null)!;
  const others = catalog.products.filter((product) => product !== blank);
  const smaller = { ...blank, selectionKey: 'blank:paper:small', specification: '中号封80×115' };
  const heavier = { ...blank, selectionKey: 'blank:heavy:large', paperType: '200g珠光艳闪', paperMaterialId: 'heavy', weight: 200 };
  const heavy = { ...catalog.papers[0]!, id: 'heavy', code: 'HEAVY', specification: '200g', weight: 200 };
  it.each([
    { title: '最后一种纸张已停用', products: others, papers: catalog.papers.slice(1) },
    { title: '最后一种纸张缺货', products: catalog.products, papers: catalog.papers.map((paper) => ({ ...paper, outOfStock: paper.id === 'paper' })) },
    { title: '原规格已停售', products: [...others, smaller], papers: catalog.papers },
    { title: '原克重已停用', products: [...others, heavier], papers: [...catalog.papers.slice(1), heavy] },
  ])('目录变化后不带入报价时的款式：$title', ({ products, papers }) => {
    const input = workbenchItemQuoteSchema.parse({ item: initial() });
    expect(matchWorkbenchTransferItem(input, { crafts, ...catalog }))
      .toMatchObject({ paperType: '160g珠光艳闪', paperWeightGsm: 160, specification: '大号封90×165' });
    expect(matchWorkbenchTransferItem(input, { crafts, products, papers })).toBeNull();
  });
  it('停用的烫金颜色仍带入，由建单页提示重选', () => {
    const input = workbenchItemQuoteSchema.parse({ item: { ...initial(), frontFoilColors: ['已停用颜色'], foilColors: ['已停用颜色'] } });
    expect(matchWorkbenchTransferItem(input, { crafts, ...catalog })).toMatchObject({ frontFoilColors: ['已停用颜色'] });
  });
  it('isolates each account and transfer, retaining only validated facts', () => {
    const storage = store();
    const input = workbenchItemQuoteSchema.parse({ item: initial() });
    const id = saveWorkbenchTransfer(storage, 'sales-1', input);
    expect(readWorkbenchTransfer(storage, 'sales-1', id)).toEqual(input);
    expect(readWorkbenchTransfer(storage, 'sales-2', id)).toBeNull();
    expect(readWorkbenchTransfer(storage, 'sales-1', '../bad')).toBeNull();
    storage.setItem(workbenchTransferKey('sales-1', id), 'invalid json');
    expect(readWorkbenchTransfer(storage, 'sales-1', id)).toBeNull();
  });
  it('expires old conditions and accepts no malformed facts', () => {
    const storage = store();
    const id = saveWorkbenchTransfer(
      storage,
      's',
      workbenchItemQuoteSchema.parse({ item: initial() }),
    );
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 31 * 60 * 1000);
    expect(readWorkbenchTransfer(storage, 's', id)).toBeNull();
    vi.restoreAllMocks();
    storage.setItem(
      workbenchTransferKey('s', id),
      JSON.stringify({ item: { quantity: -1 }, expiresAt: Date.now() + 10000 }),
    );
    expect(readWorkbenchTransfer(storage, 's', id)).toBeNull();
  });
});

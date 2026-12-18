import { describe, expect, it } from 'vitest';
import {
  createMaterialSchema,
  createOrderQuoteItemsSchema,
  createOrderSchema,
  quoteExternalOrderChargesSchema,
} from '../schemas';

function item(overrides: Record<string, unknown> = {}) {
  return {
    name: '烫金款 A',
    productId: 'product-1',
    pricingRoute: 'CUSTOM_SINGLE_FLAT_FOIL',
    productStructure: 'STANDARD_ENVELOPE',
    artworkVersion: null,
    plateGroupId: null,
    pricingGroup: null,
    manualQuoteReason: null,
    specification: '中号',
    actualWidthMm: 80,
    actualHeightMm: 115,
    paperType: '160g触感纸',
    paperWeightGsm: 160,
    quantity: 2_000,
    crafts: ['craft-foil'],
    foilColors: ['哑金', '红金'],
    foilTechnique: 'RELIEF',
    hasLocalFoil: false,
    lamination: 'NONE',
    printColors: [],
    isDoubleSided: true,
    isDoubleColor: true,
    unitPrice: null,
    fixedFee: null,
    suggestedSubtotal: null,
    priceOverrideReason: null,
    remark: null,
    ...overrides,
  };
}

it('rejects matte-gold aliases in both explicit and legacy single-side pricing facts', () => {
  for (const colors of [
    { frontFoilColors: ['哑金', '亚金'], backFoilColors: [], foilColors: ['哑金', '亚金'] },
    { foilColors: ['哑金', '亚金'] },
  ]) {
    const result = createOrderQuoteItemsSchema.safeParse({ items: [item({ ...colors, isDoubleSided: false })] });
    expect(result.success).toBe(false);
    if (result.success) continue;
    expect(result.error.issues).toEqual(expect.arrayContaining([
      expect.objectContaining({ message: '同一面的烫金颜色不能重复' }),
    ]));
  }
});

function order(overrides: Record<string, unknown> = {}) {
  return {
    customerRef: '测试客户',
    receiverName: '张三',
    receiverPhone: '13800000000',
    receiverAddress: '广东省佛山市测试路 1 号',
    expressCode: null,
    packageRequirement: null,
    remark: null,
    promisedDate: null,
    isUrgent: false,
    isSfCollect: false,
    additionalShipments: [],
    packagingGroups: [],
    items: [item()],
    ...overrides,
  };
}

it('纸张资料允许的最长名称加上最大克重后，建单和报价都能接受', () => {
  const name = '纸'.repeat(64);
  const material = { code: 'PAPER-LONG', category: 'PAPER', specification: '2000g', unit: '张', safetyStock: null, averageCost: null };
  expect(createMaterialSchema.safeParse({ ...material, name }).success).toBe(true);
  expect(createMaterialSchema.safeParse({ ...material, name: `${name}纸` }).success).toBe(false);

  const accepts = (paperType: string) => {
    const facts = item({ paperType, paperWeightGsm: 2_000 });
    const shipment = { shipmentKey: 'a', province: '广东', billableWeightKg: null, itemQuantity: 1_000, itemQuantities: [1_000] };
    return {
      order: createOrderSchema.safeParse(order({ items: [facts] })).success,
      quote: createOrderQuoteItemsSchema.safeParse({ items: [facts] }).success,
      charges: quoteExternalOrderChargesSchema.safeParse({ isSfCollect: false, shipments: [shipment],
        items: [{ quantity: 1_000, paperWeightGsm: 2_000, paperType, productStructure: 'STANDARD_ENVELOPE' }] }).success,
    };
  };
  expect(accepts(`2000g${name}`)).toEqual({ order: true, quote: true, charges: true });
  expect(accepts(`2000g${name}纸`)).toEqual({ order: false, quote: false, charges: false });
});

it.each([[20, true], [21, true], [50, true], [51, false]])('%s 款在建单与整单报价使用同一上限', (count, expected) => {
  const items = Array.from({ length: count }, (_, index) => item({ name: `款式 ${index + 1}` }));
  const results = [
    createOrderSchema.safeParse(order({ items })),
    createOrderQuoteItemsSchema.safeParse({ items, orderItemCount: Math.min(count, 50) }),
  ];
  expect(results.map((result) => result.success)).toEqual([expected, expected]);
  if (!expected) {
    expect(results.map((result) => result.error?.issues.map((issue) => issue.message)))
      .toEqual([['单工单款式不超过 50 项'], ['单工单款式不超过 50 项']]);
  }
});

it.each([
  { title: '编号重复', figs: [2, 2], path: ['items', 1, 'fig'], message: '款式编号 2 重复' },
  { title: '编号与按顺序补齐的编号重复', figs: [2, undefined], path: ['items', 1, 'fig'], message: '款式编号 2 重复' },
  { title: '编号不是正整数', figs: [0, 1], path: ['items', 0, 'fig'], message: '款式编号必须大于 0' },
])('整单报价与建单同样拒绝无效款式编号：$title', ({ figs, path, message }) => {
  const items = figs.map((fig, index) => item({ fig, name: `款式 ${index + 1}` }));
  for (const result of [
    createOrderQuoteItemsSchema.safeParse({ items, orderItemCount: 2 }),
    createOrderSchema.safeParse(order({ items })),
  ]) expect(result.error?.issues.map((issue) => ({ path: issue.path, message: issue.message }))).toEqual([{ path, message }]);
});

it('整单报价保留删除款式后不连续的编号', () => {
  const items = [2, 5].map((fig) => item({ fig, name: `款式 ${fig}` }));
  expect(createOrderQuoteItemsSchema.parse({ items, orderItemCount: 2 }).items.map((entry) => entry.fig)).toEqual([2, 5]);
});

describe('new-order pricing route schema', () => {
  it('allows three front-side custom colors and leaves their price to admin final pricing', () => {
    const result = createOrderSchema.safeParse(
      order({
        items: [
          item({
            frontFoilColors: ['哑金', '红金', '银'],
            backFoilColors: [],
            foilColors: ['哑金', '红金', '银'],
            isDoubleSided: false,
          }),
        ],
      }),
    );

    expect(result.success).toBe(true);
  });

  it('accepts double-sided custom foil facts for versioned manual-pricing rules', () => {
    const doubleSided = item({
      frontFoilColors: ['哑金'],
      backFoilColors: ['红金'],
      foilColors: ['哑金', '红金'],
      isDoubleSided: true,
      isDoubleColor: true,
    });
    const created = createOrderSchema.safeParse(
      order({ items: [doubleSided] }),
    );
    const previewed = createOrderQuoteItemsSchema.safeParse({
      items: [doubleSided],
    });

    expect(created.success).toBe(true);
    expect(previewed.success).toBe(true);
  });

  it('显式正反面各三色时允许六色聚合兼容字段', () => {
    const sixColors = item({
      frontFoilColors: ['哑金', '红金', '银色'],
      backFoilColors: ['蓝金', '浅金', '古铜金'],
      foilColors: ['哑金', '红金', '银色', '蓝金', '浅金', '古铜金'],
      isDoubleSided: true,
      isDoubleColor: true,
    });

    expect(
      createOrderSchema.safeParse(order({ items: [sixColors] })).success,
    ).toBe(true);
    expect(
      createOrderQuoteItemsSchema.safeParse({ items: [sixColors] }).success,
    ).toBe(true);
  });

  it('没有正反面事实时不把旧聚合字段放宽为单面六色', () => {
    const legacySixColors = item({
      frontFoilColors: [],
      backFoilColors: [],
      foilColors: ['哑金', '红金', '银色', '蓝金', '浅金', '古铜金'],
      isDoubleSided: false,
      isDoubleColor: true,
    });
    const result = createOrderSchema.safeParse(
      order({ items: [legacySixColors] }),
    );

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            path: expect.arrayContaining(['foilColors']),
            message: expect.stringContaining('未按正反面填写'),
          }),
        ]),
      );
    }
  });

  it('accepts back-side color-print foil facts for versioned manual-pricing rules', () => {
    const doubleSidedColorPrint = item({
      pricingRoute: 'COLOR_PRINT',
      frontFoilColors: ['哑金'],
      backFoilColors: ['哑金'],
      foilColors: ['哑金'],
      foilTechnique: 'FLAT',
      hasLocalFoil: true,
      printColors: ['C', 'M', 'Y', 'K'],
      isDoubleSided: true,
      isDoubleColor: false,
    });
    const created = createOrderSchema.safeParse(
      order({ items: [doubleSidedColorPrint] }),
    );
    const previewed = createOrderQuoteItemsSchema.safeParse({
      items: [doubleSidedColorPrint],
    });

    expect(created.success).toBe(true);
    expect(previewed.success).toBe(true);
  });

  it('still rejects more than three foil colors on either side', () => {
    const result = createOrderSchema.safeParse(
      order({
        items: [
          item({
            frontFoilColors: ['哑金', '红金', '银', '蓝金'],
            backFoilColors: [],
          }),
        ],
      }),
    );

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            path: expect.arrayContaining(['frontFoilColors']),
            message: expect.stringContaining('每面烫金颜色不超过 3 种'),
          }),
        ]),
      );
    }
  });

  it('rejects MANUAL_QUOTE at both new-order command boundaries', () => {
    const manual = item({
      pricingRoute: 'MANUAL_QUOTE',
      manualQuoteReason: '非标需人工',
    });
    const created = createOrderSchema.safeParse(order({ items: [manual] }));
    const previewed = createOrderQuoteItemsSchema.safeParse({ items: [manual] });

    expect(created.success).toBe(false);
    expect(previewed.success).toBe(false);
    for (const result of [created, previewed]) {
      if (!result.success) {
        expect(result.error.issues).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              path: expect.arrayContaining(['pricingRoute']),
              message: expect.stringContaining('三条计价路线'),
            }),
          ]),
        );
      }
    }
  });

  it('uses one internal note to admit missing catalog facts without adding a fourth route', () => {
    const configurationOutside = item({
      productId: null,
      paperType: null,
      crafts: [],
      manualQuoteReason: '客户来样纸与特殊击凸未进入规则配置',
    });

    const created = createOrderSchema.safeParse(
      order({ items: [configurationOutside] }),
    );
    const previewed = createOrderQuoteItemsSchema.safeParse({
      items: [configurationOutside],
    });

    expect(created.success).toBe(true);
    expect(previewed.success).toBe(true);
    if (created.success) {
      expect(created.data.items[0]).toMatchObject({
        pricingRoute: 'CUSTOM_SINGLE_FLAT_FOIL',
        productId: null,
        paperType: null,
        crafts: [],
        manualQuoteReason: '客户来样纸与特殊击凸未进入规则配置',
      });
    }
  });

  it('requires stock local foil facts without turning them into a fourth route', () => {
    const invalid = createOrderSchema.safeParse(
      order({
        items: [
          item({
            pricingRoute: 'STOCK_BLANK',
            hasLocalFoil: false,
            foilTechnique: 'NONE',
            foilColors: [],
          }),
        ],
      }),
    );

    expect(invalid.success).toBe(false);
    if (!invalid.success) {
      expect(invalid.error.issues.map((issue) => issue.message)).toEqual(
        expect.arrayContaining([
          expect.stringContaining('局部烫金'),
          expect.stringContaining('烫金方式'),
          expect.stringContaining('烫金颜色'),
        ]),
      );
    }
  });

  it('allows pure color print with no foil technique', () => {
    const result = createOrderSchema.safeParse(
      order({
        items: [
          item({
            pricingRoute: 'COLOR_PRINT',
            foilColors: [],
            foilTechnique: 'NONE',
            hasLocalFoil: false,
            printColors: ['C', 'M', 'Y', 'K'],
          }),
        ],
      }),
    );

    expect(result.success).toBe(true);
  });

  it('defaults omitted legacy lamination facts to no lamination', () => {
    const legacyItem = item({
      frontFoilColors: ['哑金'],
      backFoilColors: [],
      foilColors: ['哑金'],
      isDoubleSided: false,
      isDoubleColor: false,
      lamination: undefined,
    });
    const created = createOrderSchema.parse(order({ items: [legacyItem] }));
    const previewed = createOrderQuoteItemsSchema.parse({ items: [legacyItem] });

    expect(created.items[0]?.lamination).toBe('NONE');
    expect(previewed.items[0]?.lamination).toBe('NONE');
  });

  it('rejects lamination on non-color routes at both command boundaries', () => {
    const laminatedFoilItem = item({ lamination: 'MATTE' });
    const created = createOrderSchema.safeParse(
      order({ items: [laminatedFoilItem] }),
    );
    const previewed = createOrderQuoteItemsSchema.safeParse({
      items: [laminatedFoilItem],
    });

    for (const result of [created, previewed]) {
      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.error.issues).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              path: expect.arrayContaining(['lamination']),
              message: '非彩印款式的覆膜方式必须为“无覆膜”',
            }),
          ]),
        );
      }
    }
  });

  it('accepts matte lamination as a structured color-print fact', () => {
    const colorItem = item({
      pricingRoute: 'COLOR_PRINT',
      paperType: '200g铜版纸',
      paperWeightGsm: 200,
      foilColors: [],
      foilTechnique: 'NONE',
      hasLocalFoil: false,
      lamination: 'MATTE',
      printColors: ['C', 'M', 'Y', 'K'],
    });
    const created = createOrderSchema.safeParse(order({ items: [colorItem] }));
    const previewed = createOrderQuoteItemsSchema.safeParse({ items: [colorItem] });

    expect(created.success).toBe(true);
    expect(previewed.success).toBe(true);
  });

  it('rejects contradictory pure-color facts without foil colors', () => {
    const result = createOrderSchema.safeParse(
      order({
        items: [
          item({
            pricingRoute: 'COLOR_PRINT',
            foilColors: [],
            foilTechnique: 'FLAT',
            hasLocalFoil: true,
            printColors: ['C', 'M', 'Y', 'K'],
          }),
        ],
      }),
    );

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues.map((issue) => issue.message)).toEqual(
        expect.arrayContaining([
          expect.stringContaining('无烫金'),
          expect.stringContaining('不能标记局部烫金'),
        ]),
      );
    }
  });

  it('requires an explicit foil technique when color print includes foil colors', () => {
    const result = createOrderSchema.safeParse(
      order({
        items: [
          item({
            pricingRoute: 'COLOR_PRINT',
            foilColors: ['哑金'],
            foilTechnique: 'NONE',
            hasLocalFoil: false,
            printColors: ['C', 'M', 'Y', 'K'],
          }),
        ],
      }),
    );

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            path: expect.arrayContaining(['foilTechnique']),
            message: expect.stringContaining('彩印加烫金'),
          }),
        ]),
      );
    }
  });
});

import { describe, expect, it, vi } from 'vitest';
import { OrderPackagingMode } from '@/generated/prisma/enums';
import { createOrderSchema } from '@/lib/auth/schemas';
import { calculateCreateOrderQuote } from '@/lib/price/create-order';
import {
  CREATE_ORDER_GOLDEN_SNAPSHOT,
  createGoldenOrderInput,
  createGoldenOrderItem,
} from '@/lib/price/__tests__/fixtures/create-order-golden-fixtures';
import {
  buildCreateOrderQuoteInputFromCatalog,
  type CreateOrderQuoteFactsReadClient,
  type LegacyCreateOrderQuoteItemFacts,
} from '../create-order-quote-facts-adapter';
import { createPackagingRows } from '../create-packaging-selection';
import { calculatePackagingBagCount } from '../packaging-bag-count';

// 建单时删除中间一款后，剩下两款的图号是 1 和 3；提示里的款号都用图号。
const schemaItem = (fig: number, quantity = 2_000) => ({
  fig,
  name: `款式 ${fig}`,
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
  quantity,
  crafts: ['craft-foil'],
  foilColors: ['哑金'],
  foilTechnique: 'FLAT',
  hasLocalFoil: false,
  lamination: 'NONE',
  printColors: [],
  isDoubleSided: false,
  isDoubleColor: false,
  unitPrice: null,
  fixedFee: null,
  suggestedSubtotal: null,
  priceOverrideReason: null,
  remark: null,
});

const single = (itemUnitsPerBag: number[]) => ({
  name: null, mode: OrderPackagingMode.SINGLE_STYLE, actualBagCount: 200, itemUnitsPerBag,
});

function schemaMessages(items: unknown[], packagingGroups: unknown[]) {
  const result = createOrderSchema.safeParse({
    customerRef: null, receiverName: '张三', receiverPhone: '13800000000',
    receiverAddress: '广东省佛山市测试路 1 号', expressCode: null, packageRequirement: null,
    remark: null, promisedDate: null, isUrgent: false, isSfCollect: false,
    additionalShipments: [], packagingGroups, items,
  });
  return result.error?.issues.map((issue) => issue.message) ?? [];
}

const goldenItems = () => [
  createGoldenOrderItem({ itemKey: '1', fig: 1 }),
  createGoldenOrderItem({ itemKey: '2', fig: 3 }),
];

describe('图号不连续时的建单提示', () => {
  it('重复归入包装组的款式按图号指出', () => {
    expect(schemaMessages([schemaItem(1), schemaItem(3)], [single([10, 0]), single([0, 10]), single([0, 10])]))
      .toEqual(['款式 #3 只能归入一个包装组']);
  });

  it('包装袋数无法计算时按图号指出款式', () => {
    expect(calculatePackagingBagCount({
      mode: OrderPackagingMode.MIXED_STYLE, itemQuantities: [1_000, 0], itemUnitsPerBag: [5, 5], itemFigures: [1, 3],
    }).errors).toEqual(['款式 #3 数量必须是正整数']);
    expect(createPackagingRows({
      groups: [single([10, -1])], itemQuantities: [1_000, 1_000], itemFigures: [1, 3],
    })[0]!.error).toBe('款式 #3 每袋数量必须是非负整数');
  });

  it('报价资料、金额和分配数量的错误按图号指出款式，内部键不变', async () => {
    const [first, second] = goldenItems();
    const input = createGoldenOrderInput([first!, second!]);
    const quote = calculateCreateOrderQuote({
      ...input,
      packagingGroups: [...input.packagingGroups, { ...input.packagingGroups[1]!, groupKey: 'again' }],
      shipments: input.shipments.map((shipment) => ({
        ...shipment, itemQuantities: { ...shipment.itemQuantities, 2: second!.quantity - 1 },
      })),
    }, CREATE_ORDER_GOLDEN_SNAPSHOT);
    expect(quote.errors).toContain('款式只能归入一个包装组：3');
    expect(quote.errors).toContain(`款式 3 分配数量 ${second!.quantity - 1} 与款式数量 ${second!.quantity} 不一致`);

    const facts = {
      itemKey: '2', fig: 3, productId: null, pricingRoute: 'STOCK_BLANK', productStructure: 'STANDARD_ENVELOPE',
      pricingGroup: null, specification: '大号封90×165', actualWidthMm: null, actualHeightMm: null,
      paperType: null, paperWeightGsm: null, quantity: 1_000, crafts: [], foilColors: [],
      frontFoilColors: [], backFoilColors: [], foilTechnique: 'FLAT', hasLocalFoil: true, lamination: 'NONE',
    } as unknown as LegacyCreateOrderQuoteItemFacts;
    const empty = { findMany: vi.fn(async () => []) };
    await expect(buildCreateOrderQuoteInputFromCatalog(
      { product: empty, craft: empty, material: empty } as unknown as CreateOrderQuoteFactsReadClient,
      { items: [facts], packagingGroups: [], isSfCollect: true, shipments: [] },
    )).rejects.toThrow('款式 3 缺少纸张');
  });

  it('另行提供款号时只改变错误说明，报价资料仍用原编号', async () => {
    const itemLabels = new Map([['2', '9']]);
    const [first, second] = goldenItems();
    const input = createGoldenOrderInput([first!, second!]);
    expect(calculateCreateOrderQuote(input, CREATE_ORDER_GOLDEN_SNAPSHOT, itemLabels))
      .toEqual(calculateCreateOrderQuote(input, CREATE_ORDER_GOLDEN_SNAPSHOT));
    const invalid = { ...input, shipments: input.shipments.map((shipment) => ({
      ...shipment, itemQuantities: { ...shipment.itemQuantities, 2: second!.quantity - 1 },
    })) };
    expect(calculateCreateOrderQuote(invalid, CREATE_ORDER_GOLDEN_SNAPSHOT, itemLabels).errors)
      .toContain(`款式 9 分配数量 ${second!.quantity - 1} 与款式数量 ${second!.quantity} 不一致`);
  });
});

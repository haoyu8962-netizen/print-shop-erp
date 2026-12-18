import Decimal from 'decimal.js';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Prisma } from '../../../generated/prisma/client';
import {
  CustomerPriceBookPurpose,
  OrderCustomerChargeStatus,
  OrderFoilTechnique,
  OrderItemQuoteDisposition,
  OrderItemPricingRoute,
  OrderLamination,
  OrderPackagingMode,
  OrderProductStructure,
  OrderQuotedFeeCompleteness,
  OrderSettlementType,
  OrderStatus,
} from '../../../generated/prisma/enums';
import {
  buildTrustedAdminItemPricingSnapshot,
  buildTrustedAdminPackagingPricingSnapshot,
} from '../admin-pricing-snapshot';
import type { CreateOrderPriceSnapshot } from '../../price/create-order';
import { CREATE_ORDER_GOLDEN_SNAPSHOT } from '../../price/__tests__/fixtures/create-order-golden-fixtures';

const mocks = vi.hoisted(() => ({
  appendRevision: vi.fn(),
  readPublishedSnapshot: vi.fn(),
  resolveLogistics: vi.fn(),
  productFindMany: vi.fn(),
  craftFindMany: vi.fn(),
  materialFindMany: vi.fn(),
  foilFindMany: vi.fn(),
  transaction: vi.fn(),
  PublishedCreateOrderPriceAdapterError: class extends Error {},
}));

vi.mock('@/lib/db', () => ({
  db: { $transaction: mocks.transaction },
}));

vi.mock('../pricing-revision', () => ({
  appendOrderPricingRevisionInTx: mocks.appendRevision,
}));

vi.mock('../create-order-published-rule-adapter', () => ({
  PublishedCreateOrderPriceAdapterError:
    mocks.PublishedCreateOrderPriceAdapterError,
  readPublishedCreateOrderPriceSnapshot: mocks.readPublishedSnapshot,
}));

vi.mock('../../price/order-charge-service', () => {
  class OrderCustomerChargeError extends Error {}
  return {
    OrderCustomerChargeError,
    resolveExternalOrderChargesForProvisionalCreation: mocks.resolveLogistics,
  };
});

import {
  ExternalOrderQuoteChangedError,
  finalizeExternalOrderQuoteInTx,
} from '../submit-external-order';
import { quoteExternalCreateOrder } from '../create-order-quote-service';

const NOW = new Date('2026-08-28T02:00:00.000Z');
const PRICE_VERSION = CREATE_ORDER_GOLDEN_SNAPSHOT.priceVersion;

function item(overrides: Record<string, unknown> = {}) {
  return {
    id: 'item-1',
    sequence: 1,
    fig: 1,
    name: '款式 1',
    productId: 'product-stock-large-1',
    pricingRoute: 'STOCK_BLANK',
    productStructure: 'STANDARD_ENVELOPE',
    artworkVersion: null,
    plateGroupId: null,
    pricingGroup: 'LARGE',
    manualQuoteReason: null,
    specification: '大号封90×165',
    actualWidthMm: '90.00',
    actualHeightMm: '165.00',
    paperType: '160g珠光艳闪',
    paperWeightGsm: 160,
    quantity: 1_000,
    crafts: ['craft-partial'],
    foilColors: ['哑金'],
    frontFoilColors: ['哑金'],
    backFoilColors: [],
    foilTechnique: 'FLAT',
    hasLocalFoil: true,
    lamination: 'NONE',
    printColors: [],
    isDoubleSided: false,
    isDoubleColor: false,
    quoteDisposition: null,
    product: { paperMaterialId: 'paper-pearl-160' },
    ...overrides,
  };
}

function draftOrder(overrides: Record<string, unknown> = {}) {
  const items = [
    item(),
    item({
      id: 'item-2',
      sequence: 2,
      fig: 2,
      name: '款式 2',
      productId: 'product-stock-large-2',
      quantity: 500,
    }),
  ];
  return {
    id: 'order-1',
    orderNo: 'GD-260828-001',
    status: OrderStatus.DRAFT,
    settlementType: OrderSettlementType.EXTERNAL_SALES,
    isSfCollect: false,
    priceRevision: 1,
    processingAmount: '0.00',
    packagingAmount: '0.00',
    totalAmount: '0.00',
    quotedFee: null,
    quotedFeeCompleteness: null,
    quotedPricingRevisionId: null,
    quotedPricingRevision: null,
    items,
    packagingGroups: [
      {
        id: 'pack-1',
        sequence: 1,
        name: '混装',
        mode: OrderPackagingMode.MIXED_STYLE,
        actualBagCount: 125,
        lines: [
          { orderItemId: 'item-1', unitsPerBag: 8 },
          { orderItemId: 'item-2', unitsPerBag: 4 },
        ],
      },
    ],
    shipments: [
      {
        id: 'shipment-1',
        sequence: 1,
        receiverName: '收件人',
        receiverPhone: '13800138000',
        destinationProvince: '上海',
        weightKg: '12.000',
        lines: [
          { orderItemId: 'item-1', quantity: 1_000 },
          { orderItemId: 'item-2', quantity: 500 },
        ],
      },
    ],
    customerCharges: [],
    ...overrides,
  };
}

function catalogProduct(overrides: Record<string, unknown> = {}) {
  return {
    id: 'product-stock-large-1',
    code: 'EXT-STOCK-PEARL-FLASH-160-LARGE-1',
    category: 'BLANK_STOCK',
    specification: '大号封90×165',
    paperType: '160g珠光艳闪',
    paperMaterialId: 'paper-pearl-160',
    weight: 160,
    isActive: true,
    ...overrides,
  };
}

function catalogPaper(overrides: Record<string, unknown> = {}) {
  return {
    id: 'paper-pearl-160',
    name: '160g珠光艳闪',
    specification: null,
    outOfStock: false,
    isActive: true,
    ...overrides,
  };
}

function resolvedCharge(args: {
  code: 'SHIPPING_FEE' | 'PACKING_MATERIAL';
  amount: string;
  requiresAdmin?: boolean;
  ruleCode?: string | null;
  waived?: boolean;
}) {
  const shipping = args.code === 'SHIPPING_FEE';
  const ruleCode =
    args.ruleCode === undefined
      ? shipping
        ? 'ZTO_STANDARD_3_5'
        : 'CARTON_1001_2000'
      : args.ruleCode;
  return {
    shipmentKey: '1',
    categoryCode: args.code,
    categoryId: shipping ? 'cat-shipping' : 'cat-packing',
    priceBookId: PRICE_VERSION.logistics.id,
    sourceRuleId: ruleCode ? `rule-${ruleCode}` : null,
    businessKey: `SHIPMENT:1:${args.code}`,
    status: args.waived
      ? OrderCustomerChargeStatus.WAIVED
      : OrderCustomerChargeStatus.ESTIMATED,
    description: shipping ? '快递费' : '纸箱耗材',
    quantity: shipping ? '12' : '1500',
    unit: shipping ? 'kg' : '个',
    suggestedAmount: args.requiresAdmin ? null : args.amount,
    amount: args.amount,
    pricingSnapshot: {
      version: 1,
      priceBook: {
        id: PRICE_VERSION.logistics.id,
        version: PRICE_VERSION.logistics.version,
        sourceSha256: PRICE_VERSION.logistics.sourceSha256,
        policy: CREATE_ORDER_GOLDEN_SNAPSHOT.orderCharges.logisticsPolicy,
      },
      quote: { ruleCode },
      actual: {
        amount: args.amount,
        provisional: Boolean(args.requiresAdmin),
        requiresAdminConfirmation: Boolean(args.requiresAdmin),
      },
    },
    overrideReason: null,
  };
}

function resolvedLogistics(
  charges = [
    resolvedCharge({ code: 'SHIPPING_FEE', amount: '41.30' }),
    resolvedCharge({ code: 'PACKING_MATERIAL', amount: '5.00' }),
  ],
  overrides: Record<string, unknown> = {},
) {
  return {
    priceBook: {
      id: PRICE_VERSION.logistics.id,
      code: PRICE_VERSION.logistics.code,
      name: '外部销售物流',
      version: PRICE_VERSION.logistics.version,
      sourceName: 'logistics.xlsx',
      sourceSha256: PRICE_VERSION.logistics.sourceSha256,
      policy: CREATE_ORDER_GOLDEN_SNAPSHOT.orderCharges.logisticsPolicy,
    },
    charges,
    totalAmount: charges
      .reduce((sum, charge) => sum + Number(charge.amount), 0)
      .toFixed(2),
    requiresAdminConfirmation: charges.some(
      (charge) =>
        charge.pricingSnapshot.actual.requiresAdminConfirmation === true,
    ),
    ...overrides,
  };
}

function availabilityRows(order: ReturnType<typeof draftOrder>) {
  return order.items.map((orderItem) => ({
    id: orderItem.product?.paperMaterialId ?? `fallback-${orderItem.id}`,
    name: orderItem.paperType ?? '未知纸张',
    normalizedName: String(
      orderItem.paperType ?? '未知纸张',
    ).toLocaleLowerCase('zh-CN'),
    specification: null,
    isActive: true,
    outOfStock: false,
  }));
}

function txFor(
  order = draftOrder(),
  paperRows = availabilityRows(order),
) {
  // 与数据库一致：按业务键覆盖原收费行，再汇总全部明细。
  const chargeAmounts = new Map<string, string | null>(
    (order.customerCharges as Array<{ businessKey?: string; amount: string | null }>).map((charge, index) => [charge.businessKey ?? `row-${index}`, charge.amount]),
  );
  return {
    $executeRaw: vi.fn().mockResolvedValue(1),
    $queryRaw: vi.fn().mockResolvedValue(paperRows),
    order: {
      findUnique: vi.fn().mockResolvedValue(order),
      update: vi.fn().mockResolvedValue({ id: order.id }),
    },
    orderItem: { update: vi.fn().mockResolvedValue({ id: 'item' }) },
    orderPackagingGroup: {
      update: vi.fn().mockResolvedValue({ id: 'pack-1' }),
    },
    orderCustomerCharge: {
      upsert: vi.fn(async ({ create }: { create: { businessKey: string; amount: string | null } }) => {
        chargeAmounts.set(create.businessKey, create.amount);
        return { id: 'charge' };
      }),
      aggregate: vi.fn(async () => ({ _sum: { amount: [...chargeAmounts.values()].reduce((sum, amount) => sum.plus(amount ?? 0), new Decimal(0)).toFixed(2) } })),
    },
    customerChargeCategory: {
      findUnique: vi.fn().mockResolvedValue({
        id: 'cat-plate',
        isActive: true,
      }),
    },
    orderPriceVersionLock: {
      createMany: vi.fn().mockResolvedValue({ count: 2 }),
    },
    product: { findMany: mocks.productFindMany },
    craft: { findMany: mocks.craftFindMany },
    material: {
      findMany: (args: { where?: { category?: unknown } }) =>
        args.where?.category === 'FOIL' ? mocks.foilFindMany(args) : mocks.materialFindMany(args),
    },
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.readPublishedSnapshot.mockResolvedValue(
    CREATE_ORDER_GOLDEN_SNAPSHOT,
  );
  mocks.resolveLogistics.mockResolvedValue(resolvedLogistics());
  mocks.productFindMany.mockResolvedValue([
    catalogProduct(),
    catalogProduct({
      id: 'product-stock-large-2',
      code: 'EXT-STOCK-PEARL-FLASH-160-LARGE-2',
    }),
  ]);
  mocks.craftFindMany.mockResolvedValue([
    { id: 'craft-partial', code: 'FLAT_FOIL_PARTIAL', isActive: true },
  ]);
  mocks.materialFindMany.mockResolvedValue([catalogPaper()]);
  mocks.foilFindMany.mockResolvedValue([{ name: '亚金' }]);
  mocks.appendRevision.mockResolvedValue({
    pricingRevisionId: 'revision-2',
    priceRevision: 2,
    orderRevision: 1,
    snapshot: {},
  });
});

async function currentQuoteToken(order = draftOrder()): Promise<string> {
  const tx = txFor(order);
  try {
    await finalizeExternalOrderQuoteInTx(
      tx as unknown as Prisma.TransactionClient,
      'order-1',
      'sales-1',
      NOW,
      null,
    );
  } catch (error) {
    if (error instanceof ExternalOrderQuoteChangedError) {
      for (const mock of [
        mocks.readPublishedSnapshot,
        mocks.resolveLogistics,
        mocks.productFindMany,
        mocks.craftFindMany,
        mocks.materialFindMany,
      ]) {
        mock.mockClear();
      }
      return error.quoteToken;
    }
    throw error;
  }
  throw new Error('预期未携带 token 时返回 QUOTE_CHANGED');
}

describe('finalizeExternalOrderQuoteInTx', () => {
  it('提交已配置、没有计价组的新专版规格时保存待核款，不带入中号金额', async () => {
    const specification = '特大封100.5×180';
    mocks.productFindMany.mockResolvedValue([catalogProduct({ category: 'CUSTOM_FLAT_FOIL', specification })]);
    mocks.craftFindMany.mockResolvedValue([
      { id: 'craft-partial', code: 'FLAT_FOIL_PARTIAL', isActive: true },
      { id: 'craft-full', code: 'FLAT_FOIL_SINGLE', isActive: true },
    ]);
    const order = draftOrder();
    Object.assign(order.items[0]!, {
      pricingRoute: 'CUSTOM_SINGLE_FLAT_FOIL', pricingGroup: null, specification,
      crafts: ['craft-full'], hasLocalFoil: false, actualWidthMm: '100.50', actualHeightMm: '180.00',
    });
    const token = await currentQuoteToken(order);
    const tx = txFor(order);
    const result = await finalizeExternalOrderQuoteInTx(tx as unknown as Prisma.TransactionClient, 'order-1', 'sales-1', NOW, token);
    expect(result.manualItemIds).toEqual(['item-1']);
    expect(tx.orderItem.update).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: 'item-1' }, data: expect.objectContaining({
        quoteDisposition: 'MANUAL_PRICING_REQUIRED', quotedAmount: null,
        pricingSnapshot: expect.objectContaining({ input: expect.objectContaining({ specification: '特大封', pricingGroup: null }) }),
      }),
    }));
  });

  it('销售确认已改尺寸的专版草稿时排除标准加工价，并保存工厂待核尺寸', async () => {
    mocks.productFindMany.mockResolvedValue([catalogProduct({ category: 'CUSTOM_FLAT_FOIL' })]);
    mocks.craftFindMany.mockResolvedValue([
      { id: 'craft-partial', code: 'FLAT_FOIL_PARTIAL', isActive: true },
      { id: 'craft-full', code: 'FLAT_FOIL_SINGLE', isActive: true },
    ]);
    const order = draftOrder();
    Object.assign(order.items[0]!, { pricingRoute: 'CUSTOM_SINGLE_FLAT_FOIL', crafts: ['craft-full'],
      hasLocalFoil: false, customSizeRequested: true, actualWidthMm: null, actualHeightMm: null });
    const token = await currentQuoteToken(order);
    const tx = txFor(order);
    const result = await finalizeExternalOrderQuoteInTx(tx as unknown as Prisma.TransactionClient, 'order-1', 'sales-1', NOW, token);
    expect(result.manualItemIds).toEqual(['item-1']);
    expect(tx.orderItem.update).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: 'item-1' }, data: expect.objectContaining({
        quoteDisposition: 'MANUAL_PRICING_REQUIRED', quotedAmount: null,
        pricingSnapshot: expect.objectContaining({ input: expect.objectContaining({
          requestedDimensions: { widthMm: null, heightMm: null },
        }) }),
      }),
    }));
    Object.assign(order.items[0]!, { actualWidthMm: '90.50', actualHeightMm: '165.00' });
    expect(await currentQuoteToken(order)).not.toBe(token);
  });

  it.each([
    { title: '未提供编号时按顺序编号', figs: [undefined, undefined] as const },
    { title: '删除前面的款式后保留原编号', figs: [2, 5] as const },
  ])('预览与提交使用同一组 canonical 事实时 token 可直接验证：$title', async ({ figs }) => {
    const order = draftOrder({
      items: [
        item({ fig: figs[0] ?? 1 }),
        item({ id: 'item-2', sequence: 2, fig: figs[1] ?? 2, name: '款式 2', productId: 'product-stock-large-2', quantity: 500 }),
      ],
      shipments: [
        {
          id: 'shipment-1',
          sequence: 1,
          receiverName: '收件人',
          receiverPhone: '13800138000',
          destinationProvince: '上海',
          // A newly-created draft has no trusted fulfilment weight. Browser
          // quotedWeightKg is not persisted into this field.
          weightKg: null,
          lines: [
            { orderItemId: 'item-1', quantity: 1_000 },
            { orderItemId: 'item-2', quantity: 500 },
          ],
        },
      ],
    });
    const previewTx = txFor(order);
    mocks.transaction.mockImplementation(async (run) => run(previewTx));
    mocks.resolveLogistics.mockResolvedValue(
      resolvedLogistics([
        resolvedCharge({ code: 'SHIPPING_FEE', amount: '30.80' }),
        resolvedCharge({ code: 'PACKING_MATERIAL', amount: '5.00' }),
      ]),
    );
    const preview = await quoteExternalCreateOrder(
      {
        factsKey: 'browser-facts-key',
        settlementType: OrderSettlementType.EXTERNAL_SALES,
        items: [
          {
            fig: figs[0],
            productId: 'product-stock-large-1',
            pricingRoute: OrderItemPricingRoute.STOCK_BLANK,
            productStructure: OrderProductStructure.STANDARD_ENVELOPE,
            artworkVersion: null,
            plateGroupId: null,
            pricingGroup: 'LARGE',
            specification: '大号封90×165',
            actualWidthMm: 90,
            actualHeightMm: 165,
            paperType: '160g珠光艳闪',
            paperWeightGsm: 160,
            quantity: 1_000,
            crafts: ['craft-partial'],
            frontFoilColors: ['哑金'],
            backFoilColors: [],
            foilColors: ['哑金'],
            foilTechnique: OrderFoilTechnique.FLAT,
            hasLocalFoil: true,
            lamination: OrderLamination.NONE,
            printColors: [],
            isDoubleSided: false,
            isDoubleColor: false,
          },
          {
            fig: figs[1],
            productId: 'product-stock-large-2',
            pricingRoute: OrderItemPricingRoute.STOCK_BLANK,
            productStructure: OrderProductStructure.STANDARD_ENVELOPE,
            artworkVersion: null,
            plateGroupId: null,
            pricingGroup: 'LARGE',
            specification: '大号封90×165',
            actualWidthMm: 90,
            actualHeightMm: 165,
            paperType: '160g珠光艳闪',
            paperWeightGsm: 160,
            quantity: 500,
            crafts: ['craft-partial'],
            frontFoilColors: ['哑金'],
            backFoilColors: [],
            foilColors: ['哑金'],
            foilTechnique: OrderFoilTechnique.FLAT,
            hasLocalFoil: true,
            lamination: OrderLamination.NONE,
            printColors: [],
            isDoubleSided: false,
            isDoubleColor: false,
          },
        ],
        orderItemCount: 2,
        packagingGroups: [
          {
            groupKey: '1',
            mode: OrderPackagingMode.MIXED_STYLE,
            actualBagCount: 125,
            itemUnitsPerBag: [8, 4],
          },
        ],
        logistics: {
          isSfCollect: false,
          items: [],
          shipments: [
            {
              shipmentKey: '1',
              province: '上海',
              billableWeightKg: '999',
              itemQuantity: 1_500,
              itemQuantities: [1_000, 500],
            },
          ],
        },
      },
      NOW,
    );
    const submitTx = txFor(order);

    const result = await finalizeExternalOrderQuoteInTx(
      submitTx as unknown as Prisma.TransactionClient,
      order.id,
      'sales-1',
      NOW,
      preview.quoteToken,
    );

    expect(result).toMatchObject({
      quotedFee: '335.80',
      quotedFeeCompleteness:
        OrderQuotedFeeCompleteness.COMPLETE,
      reused: false,
    });
  });

  it('报价 token 缺失或过期时返回纯引擎最新摘要且不写财务事实', async () => {
    const tx = txFor();

    await expect(
      finalizeExternalOrderQuoteInTx(
        tx as unknown as Prisma.TransactionClient,
        'order-1',
        'sales-1',
        NOW,
        'create-order-quote-v2:'.concat('0'.repeat(64)),
      ),
    ).rejects.toMatchObject({
      quotedFee: '346.30',
      quotedFeeCompleteness:
        OrderQuotedFeeCompleteness.COMPLETE,
    });

    expect(mocks.resolveLogistics).not.toHaveBeenCalled();
    expect(tx.customerChargeCategory.findUnique).not.toHaveBeenCalled();
    expect(tx.orderItem.update).not.toHaveBeenCalled();
    expect(tx.orderPackagingGroup.update).not.toHaveBeenCalled();
    expect(tx.orderCustomerCharge.upsert).not.toHaveBeenCalled();
    expect(mocks.appendRevision).not.toHaveBeenCalled();
    expect(tx.orderPriceVersionLock.createMany).not.toHaveBeenCalled();
    expect(tx.order.update).not.toHaveBeenCalled();
  });

  it('只从持久化事实重算，写入 v2 明细并同时锁定双价目版本', async () => {
    const expectedQuoteToken = await currentQuoteToken();
    const tx = txFor();

    const result = await finalizeExternalOrderQuoteInTx(
      tx as unknown as Prisma.TransactionClient,
      'order-1',
      'sales-1',
      NOW,
      expectedQuoteToken,
    );

    expect(result).toMatchObject({
      pricingRevisionId: 'revision-2',
      priceRevision: 2,
      quotedFee: '346.30',
      quotedFeeCompleteness:
        OrderQuotedFeeCompleteness.COMPLETE,
      processingAmount: '300.00',
      packagingAmount: '25.00',
      logisticsAmount: '46.30',
      totalAmount: '346.30',
      manualItemIds: [],
      reused: false,
    });
    expect(mocks.readPublishedSnapshot).toHaveBeenCalledWith(tx, {
      now: NOW,
      snapshotLockHeld: true,
    });
    expect(mocks.productFindMany).not.toHaveBeenCalled();
    expect(mocks.resolveLogistics).toHaveBeenCalledWith(
      tx,
      {
        isSfCollect: false,
        shipments: [
          expect.objectContaining({
            shipmentKey: '1',
            province: '上海',
            billableWeightKg: '12',
            itemQuantity: 1_500,
            shippingFee: null,
            packingMaterialFee: null,
            overrideReason: null,
            weightItems: [
              expect.objectContaining({ itemKey: '1', quantity: 1_000 }),
              expect.objectContaining({ itemKey: '2', quantity: 500 }),
            ],
          }),
        ],
      },
      NOW,
      { snapshotLockHeld: true },
    );
    expect(tx.order.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({
        select: expect.objectContaining({
          packagingGroups: expect.objectContaining({
            select: expect.objectContaining({
              lines: expect.objectContaining({
                select: { orderItemId: true, unitsPerBag: true },
              }),
            }),
          }),
        }),
      }),
    );
    expect(tx.orderItem.update).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        data: expect.objectContaining({
          quotedAmount: '170.00',
          pricingSnapshot: expect.objectContaining({
            version: 1,
            schemaVersion: 2,
            engineVersion: 'CREATE_ORDER_PURE_V1',
            source: 'EXTERNAL_SUBMIT_QUOTE',
          }),
        }),
      }),
    );
    expect(tx.orderPackagingGroup.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          subtotal: '25.00',
          pricingSnapshot: expect.objectContaining({
            schemaVersion: 2,
            engineVersion: 'CREATE_ORDER_PURE_V1',
            bagCount: 125,
          }),
        }),
      }),
    );
    expect(tx.orderCustomerCharge.upsert).toHaveBeenCalledTimes(2);
    expect(tx.orderPriceVersionLock.createMany).toHaveBeenCalledWith({
      data: [
        expect.objectContaining({
          purpose: CustomerPriceBookPurpose.PROCESSING,
          priceBookId: PRICE_VERSION.processing.id,
          priceBookVersion: PRICE_VERSION.processing.version,
          sourceSha256: PRICE_VERSION.processing.sourceSha256,
        }),
        expect.objectContaining({
          purpose: CustomerPriceBookPurpose.LOGISTICS,
          priceBookId: PRICE_VERSION.logistics.id,
          priceBookVersion: PRICE_VERSION.logistics.version,
          sourceSha256: PRICE_VERSION.logistics.sourceSha256,
        }),
      ],
    });
    expect(mocks.appendRevision).toHaveBeenCalledWith(
      tx,
      expect.objectContaining({
        status: 'AUTO_CONFIRMED',
        orderFeeSnapshot: {
          quotedFee: '346.30',
          confirmedFee: null,
          settledFee: null,
        },
        metadata: expect.objectContaining({
          engineVersion: 'CREATE_ORDER_PURE_V1',
          priceBooks: PRICE_VERSION,
        }),
      }),
    );
    expect(tx.order.update).toHaveBeenNthCalledWith(2, {
      where: { id: 'order-1' },
      data: {
        quotedFee: '346.30',
        quotedFeeCompleteness:
          OrderQuotedFeeCompleteness.COMPLETE,
        quotedPricingRevisionId: 'revision-2',
        confirmedFee: null,
        settledFee: null,
      },
      select: { id: true },
    });
  });

  it('纯彩印无烫金提交时不查不写制版费且自动确认完整报价', async () => {
    const order = draftOrder({
      items: [
        item({
          id: 'item-print',
          productId: 'product-print-large',
          pricingRoute: OrderItemPricingRoute.COLOR_PRINT,
          paperType: '200g铜版纸',
          paperWeightGsm: 200,
          quantity: 2_000,
          crafts: ['craft-print'],
          foilColors: [],
          frontFoilColors: [],
          backFoilColors: [],
          foilTechnique: OrderFoilTechnique.NONE,
          hasLocalFoil: false,
          printColors: ['CMYK'],
          product: { paperMaterialId: 'paper-coated-200' },
        }),
      ],
      packagingGroups: [
        {
          id: 'pack-1',
          sequence: 1,
          name: '单装',
          mode: OrderPackagingMode.SINGLE_STYLE,
          actualBagCount: 200,
          lines: [{ orderItemId: 'item-print', unitsPerBag: 10 }],
        },
      ],
      shipments: [
        {
          id: 'shipment-1',
          sequence: 1,
          receiverName: '收件人',
          receiverPhone: '13800138000',
          destinationProvince: '上海',
          weightKg: '12.000',
          lines: [{ orderItemId: 'item-print', quantity: 2_000 }],
        },
      ],
    });
    mocks.productFindMany.mockResolvedValue([
      catalogProduct({
        id: 'product-print-large',
        code: 'PRINT-COATED-200-LARGE',
        category: 'COLOR_PRINT',
        paperType: '200g铜版纸',
        paperMaterialId: 'paper-coated-200',
        weight: 200,
      }),
    ]);
    mocks.craftFindMany.mockResolvedValue([
      { id: 'craft-print', code: 'COATED_COLOR_PRINT', isActive: true },
    ]);
    mocks.materialFindMany.mockResolvedValue([
      catalogPaper({
        id: 'paper-coated-200',
        name: '铜版纸',
        specification: '200g',
      }),
    ]);

    const expectedQuoteToken = await currentQuoteToken(order);
    const tx = txFor(order);
    const result = await finalizeExternalOrderQuoteInTx(
      tx as unknown as Prisma.TransactionClient,
      order.id,
      'sales-1',
      NOW,
      expectedQuoteToken,
    );

    expect(result).toMatchObject({
      quotedFee: '516.30',
      quotedFeeCompleteness: OrderQuotedFeeCompleteness.COMPLETE,
      processingAmount: '470.00',
      logisticsAmount: '46.30',
      totalAmount: '516.30',
      manualItemIds: [],
    });
    expect(tx.customerChargeCategory.findUnique).not.toHaveBeenCalled();
    expect(tx.orderCustomerCharge.upsert).toHaveBeenCalledTimes(2);
    expect(tx.orderCustomerCharge.upsert.mock.calls).not.toEqual(
      expect.arrayContaining([
        [
          expect.objectContaining({
            where: {
              orderId_businessKey: {
                orderId: order.id,
                businessKey: 'ORDER:PLATE_MAKING_FEE:PENDING',
              },
            },
          }),
        ],
      ]),
    );
    expect(mocks.appendRevision).toHaveBeenCalledWith(
      tx,
      expect.objectContaining({
        status: 'AUTO_CONFIRMED',
        orderFeeSnapshot: {
          quotedFee: '516.30',
          confirmedFee: null,
          settledFee: null,
        },
        metadata: expect.objectContaining({
          quotedFeeCompleteness: OrderQuotedFeeCompleteness.COMPLETE,
          pureQuote: expect.objectContaining({
            pendingLineCodes: [],
            pendingReasons: [],
          }),
        }),
      }),
    );
  });

  it('彩印单色烫金以含版费原子套餐提交，不再写独立制版费', async () => {
    const order = draftOrder({
      items: [
        item({
          id: 'item-print-foil',
          productId: 'product-print-large',
          pricingRoute: OrderItemPricingRoute.COLOR_PRINT,
          paperType: '200g铜版纸',
          paperWeightGsm: 200,
          quantity: 2_000,
          crafts: ['craft-print-foil'],
          foilColors: ['哑金'],
          frontFoilColors: ['哑金'],
          backFoilColors: [],
          foilTechnique: OrderFoilTechnique.FLAT,
          hasLocalFoil: true,
          printColors: ['CMYK'],
          product: { paperMaterialId: 'paper-coated-200' },
        }),
      ],
      packagingGroups: [
        {
          id: 'pack-1',
          sequence: 1,
          name: '单装',
          mode: OrderPackagingMode.SINGLE_STYLE,
          actualBagCount: 200,
          lines: [{ orderItemId: 'item-print-foil', unitsPerBag: 10 }],
        },
      ],
      shipments: [
        {
          id: 'shipment-1',
          sequence: 1,
          receiverName: '收件人',
          receiverPhone: '13800138000',
          destinationProvince: '上海',
          weightKg: '12.000',
          lines: [{ orderItemId: 'item-print-foil', quantity: 2_000 }],
        },
      ],
    });
    mocks.productFindMany.mockResolvedValue([
      catalogProduct({
        id: 'product-print-large',
        code: 'PRINT-COATED-200-LARGE',
        category: 'COLOR_PRINT',
        paperType: '200g铜版纸',
        paperMaterialId: 'paper-coated-200',
        weight: 200,
      }),
    ]);
    mocks.craftFindMany.mockResolvedValue([
      {
        id: 'craft-print-foil',
        code: 'COATED_COLOR_PRINT_FOIL',
        isActive: true,
      },
    ]);
    mocks.materialFindMany.mockResolvedValue([
      catalogPaper({
        id: 'paper-coated-200',
        name: '铜版纸',
        specification: '200g',
      }),
    ]);

    const expectedQuoteToken = await currentQuoteToken(order);
    const tx = txFor(order);
    const result = await finalizeExternalOrderQuoteInTx(
      tx as unknown as Prisma.TransactionClient,
      order.id,
      'sales-1',
      NOW,
      expectedQuoteToken,
    );

    expect(result).toMatchObject({
      quotedFee: '766.30',
      quotedFeeCompleteness: OrderQuotedFeeCompleteness.COMPLETE,
      processingAmount: '720.00',
      logisticsAmount: '46.30',
      totalAmount: '766.30',
      manualItemIds: [],
    });
    expect(tx.customerChargeCategory.findUnique).not.toHaveBeenCalled();
    expect(tx.orderCustomerCharge.upsert).toHaveBeenCalledTimes(2);
    expect(tx.orderItem.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'item-print-foil' },
        data: expect.objectContaining({
          quotedAmount: '700.00',
          quoteDisposition: OrderItemQuoteDisposition.PRICED,
        }),
      }),
    );
    expect(mocks.appendRevision).toHaveBeenCalledWith(
      tx,
      expect.objectContaining({
        status: 'AUTO_CONFIRMED',
        metadata: expect.objectContaining({
          quotedFeeCompleteness: OrderQuotedFeeCompleteness.COMPLETE,
          pureQuote: expect.objectContaining({
            pendingLineCodes: [],
            manualReasons: [],
          }),
        }),
      }),
    );
  });

  it('非空白缺价时款式、包装和物流均转人工，不把 0 元当作报价', async () => {
    const order = draftOrder({
      items: [
        item(),
        item({
          id: 'item-2',
          sequence: 2,
          fig: 2,
          name: '款式 2',
          productId: 'product-red-large',
          pricingRoute: OrderItemPricingRoute.CUSTOM_SINGLE_FLAT_FOIL,
          crafts: ['craft-full'],
          paperType: '180g红卡',
          paperWeightGsm: 180,
          quantity: 500,
          product: { paperMaterialId: 'paper-red-180' },
        }),
      ],
    });
    const manualSnapshot: CreateOrderPriceSnapshot = {
      ...CREATE_ORDER_GOLDEN_SNAPSHOT,
      full: { ...CREATE_ORDER_GOLDEN_SNAPSHOT.full, unitPrices: [] },
      orderCharges: {
        ...CREATE_ORDER_GOLDEN_SNAPSHOT.orderCharges,
        rules: CREATE_ORDER_GOLDEN_SNAPSHOT.orderCharges.rules.filter(
          (rule) => rule.kind !== 'PACKAGING',
        ),
      },
    };
    mocks.readPublishedSnapshot.mockResolvedValue(manualSnapshot);
    mocks.productFindMany.mockResolvedValue([
      catalogProduct(),
      catalogProduct({
        id: 'product-red-large',
        code: 'EXT-CUSTOM-RED-180-LARGE',
        category: 'CUSTOM_FLAT_FOIL',
        paperType: '180g红卡',
        paperMaterialId: 'paper-red-180',
        weight: 180,
      }),
    ]);
    mocks.craftFindMany.mockResolvedValue([
      { id: 'craft-partial', code: 'FLAT_FOIL_PARTIAL', isActive: true },
      { id: 'craft-full', code: 'FLAT_FOIL_SINGLE', isActive: true },
    ]);
    mocks.materialFindMany.mockResolvedValue([
      catalogPaper(),
      catalogPaper({
        id: 'paper-red-180',
        name: '180g红卡',
      }),
    ]);
    mocks.resolveLogistics.mockResolvedValue(
      resolvedLogistics([
        resolvedCharge({ code: 'SHIPPING_FEE', amount: '41.30' }),
        resolvedCharge({
          code: 'PACKING_MATERIAL',
          amount: '0.00',
          requiresAdmin: true,
          ruleCode: null,
        }),
      ]),
    );

    const expectedQuoteToken = await currentQuoteToken(order);
    const tx = txFor(order);
    const result = await finalizeExternalOrderQuoteInTx(
      tx as unknown as Prisma.TransactionClient,
      'order-1',
      'sales-1',
      NOW,
      expectedQuoteToken,
    );

    expect(result).toMatchObject({
      quotedFee: '211.30',
      quotedFeeCompleteness:
        OrderQuotedFeeCompleteness.EXCLUDES_MANUAL_ITEMS,
      processingAmount: '170.00',
      packagingAmount: '0.00',
      logisticsAmount: '41.30',
      manualItemIds: ['item-2'],
    });
    expect(tx.orderItem.update).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        where: { id: 'item-2' },
        data: expect.objectContaining({
          quoteDisposition:
            OrderItemQuoteDisposition.MANUAL_PRICING_REQUIRED,
          quotedAmount: null,
          pricingSnapshot: expect.objectContaining({
            version: 1,
            schemaVersion: 2,
            complete: false,
            suggestedSubtotal: null,
            engineVersion: 'CREATE_ORDER_PURE_V1',
            source: 'EXTERNAL_SUBMIT_MANUAL_REQUIRED',
            actual: expect.objectContaining({ amount: null }),
          }),
        }),
      }),
    );
    expect(tx.orderPackagingGroup.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          suggestedSubtotal: null,
          pricingSnapshot: expect.objectContaining({
            actual: expect.objectContaining({ amount: null }),
          }),
        }),
      }),
    );
    expect(tx.orderCustomerCharge.upsert).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        create: expect.objectContaining({
          businessKey: 'SHIPMENT:1:PACKING_MATERIAL',
          status: OrderCustomerChargeStatus.PENDING_AMOUNT,
          suggestedAmount: null,
          amount: null,
        }),
        update: expect.objectContaining({
          status: OrderCustomerChargeStatus.PENDING_AMOUNT,
          amount: null,
        }),
      }),
    );
    expect(mocks.appendRevision).toHaveBeenCalledWith(
      tx,
      expect.objectContaining({
        status: 'PENDING_ADMIN_CONFIRMATION',
        expectedPriceRevision: 1,
      }),
    );
  });

  it('空白封缺价时拒绝首次提交且不写入任何金额', async () => {
    const order = draftOrder({
      items: [
        item(),
        item({
          id: 'item-2',
          sequence: 2,
          fig: 2,
          name: '款式 2',
          productId: 'product-red-large',
          paperType: '180g红卡',
          paperWeightGsm: 180,
          quantity: 500,
          product: { paperMaterialId: 'paper-red-180' },
        }),
      ],
    });
    const manualSnapshot: CreateOrderPriceSnapshot = {
      ...CREATE_ORDER_GOLDEN_SNAPSHOT,
      partial: {
        ...CREATE_ORDER_GOLDEN_SNAPSHOT.partial,
        blankUnitPrices:
          CREATE_ORDER_GOLDEN_SNAPSHOT.partial.blankUnitPrices.map((row) =>
            row.paperType === '红卡' ? { ...row, unitPrice: null } : row,
          ),
      },
      orderCharges: {
        ...CREATE_ORDER_GOLDEN_SNAPSHOT.orderCharges,
        rules: CREATE_ORDER_GOLDEN_SNAPSHOT.orderCharges.rules.filter(
          (rule) => rule.kind !== 'PACKAGING',
        ),
      },
    };
    mocks.readPublishedSnapshot.mockResolvedValue(manualSnapshot);
    mocks.productFindMany.mockResolvedValue([
      catalogProduct(),
      catalogProduct({
        id: 'product-red-large',
        code: 'EXT-STOCK-RED-180-LARGE',
        paperType: '180g红卡',
        paperMaterialId: 'paper-red-180',
        weight: 180,
      }),
    ]);
    mocks.materialFindMany.mockResolvedValue([
      catalogPaper(),
      catalogPaper({
        id: 'paper-red-180',
        name: '180g红卡',
      }),
    ]);
    mocks.resolveLogistics.mockResolvedValue(
      resolvedLogistics([
        resolvedCharge({ code: 'SHIPPING_FEE', amount: '41.30' }),
        resolvedCharge({
          code: 'PACKING_MATERIAL',
          amount: '0.00',
          requiresAdmin: true,
          ruleCode: null,
        }),
      ]),
    );

    const tx = txFor(order);
    await expect(finalizeExternalOrderQuoteInTx(tx as unknown as Prisma.TransactionClient,
      'order-1', 'sales-1', NOW, null)).rejects.toThrow('未启用');
    expect(tx.orderItem.update).not.toHaveBeenCalled();
    expect(tx.orderPackagingGroup.update).not.toHaveBeenCalled();
    expect(tx.orderCustomerCharge.upsert).not.toHaveBeenCalled();
    expect(mocks.appendRevision).not.toHaveBeenCalled();
  });

  it('顺丰到付与默认零版费仍可完整自动报价', async () => {
    const order = draftOrder({ isSfCollect: true });
    mocks.resolveLogistics.mockResolvedValue(
      resolvedLogistics([
        resolvedCharge({
          code: 'SHIPPING_FEE',
          amount: '0.00',
          ruleCode: null,
          waived: true,
        }),
        resolvedCharge({ code: 'PACKING_MATERIAL', amount: '5.00' }),
      ]),
    );
    const token = await currentQuoteToken(order);
    const tx = txFor(order);

    const result = await finalizeExternalOrderQuoteInTx(
      tx as unknown as Prisma.TransactionClient,
      order.id,
      'sales-1',
      NOW,
      token,
    );

    expect(result).toMatchObject({
      quotedFee: '305.00',
      quotedFeeCompleteness:
        OrderQuotedFeeCompleteness.COMPLETE,
    });
    expect(tx.orderCustomerCharge.upsert).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        create: expect.objectContaining({
          status: OrderCustomerChargeStatus.WAIVED,
          amount: '0.00',
        }),
      }),
    );
    expect(tx.orderCustomerCharge.upsert).toHaveBeenCalledTimes(2);
  });

  it('物流持久化金额与纯引擎不一致时拒绝任何财务写入', async () => {
    const token = await currentQuoteToken();
    mocks.resolveLogistics.mockResolvedValue(
      resolvedLogistics([
        resolvedCharge({ code: 'SHIPPING_FEE', amount: '40.00' }),
        resolvedCharge({ code: 'PACKING_MATERIAL', amount: '5.00' }),
      ]),
    );
    const tx = txFor();

    await expect(
      finalizeExternalOrderQuoteInTx(
        tx as unknown as Prisma.TransactionClient,
        'order-1',
        'sales-1',
        NOW,
        token,
      ),
    ).rejects.toThrow('物流持久化金额与纯引擎结果不一致');
    expect(tx.customerChargeCategory.findUnique).not.toHaveBeenCalled();
    expect(tx.orderItem.update).not.toHaveBeenCalled();
    expect(tx.orderCustomerCharge.upsert).not.toHaveBeenCalled();
  });

  it('物流持久化规则版本与纯引擎不一致时拒绝写入', async () => {
    const token = await currentQuoteToken();
    mocks.resolveLogistics.mockResolvedValue(
      resolvedLogistics(undefined, {
        priceBook: {
          ...resolvedLogistics().priceBook,
          policy: {
            ...CREATE_ORDER_GOLDEN_SNAPSHOT.orderCharges.logisticsPolicy,
            ruleVersion: 'forged-rule-version',
          },
        },
      }),
    );
    const tx = txFor();

    await expect(
      finalizeExternalOrderQuoteInTx(
        tx as unknown as Prisma.TransactionClient,
        'order-1',
        'sales-1',
        NOW,
        token,
      ),
    ).rejects.toThrow('物流持久化的计费规则版本与纯引擎不一致');
    expect(tx.orderItem.update).not.toHaveBeenCalled();
    expect(tx.orderCustomerCharge.upsert).not.toHaveBeenCalled();
  });

  it('默认零版费无需收费类目，不在提交端创建或改配置', async () => {
    const token = await currentQuoteToken();
    const tx = txFor();
    tx.customerChargeCategory.findUnique.mockResolvedValue(null);

    await expect(
      finalizeExternalOrderQuoteInTx(
        tx as unknown as Prisma.TransactionClient,
        'order-1',
        'sales-1',
        NOW,
        token,
      ),
    ).resolves.toMatchObject({ quotedFeeCompleteness: OrderQuotedFeeCompleteness.COMPLETE });
    expect(tx.customerChargeCategory.findUnique).not.toHaveBeenCalled();
    expect(tx.orderCustomerCharge.upsert).toHaveBeenCalledTimes(2);
  });

  it('拒绝停用前保存的 120g 草稿，即使纸张仍为启用状态', async () => {
    const order = draftOrder({ items: [item({
      product: { paperMaterialId: 'paper-120' },
      paperType: '120g珠光艳闪', paperWeightGsm: 120,
    })] });
    const tx = txFor(order, [{ id: 'paper-120', name: '120g珠光艳闪',
      normalizedName: '120g珠光艳闪', specification: null, isActive: true, outOfStock: false }]);
    await expect(finalizeExternalOrderQuoteInTx(tx as unknown as Prisma.TransactionClient,
      'order-1', 'sales-1', NOW)).rejects.toThrow('已缺货或停用');
    expect(mocks.readPublishedSnapshot).not.toHaveBeenCalled();
    expect(tx.orderItem.update).not.toHaveBeenCalled();
  });

  it('纸张缺货时在读价目前拒绝提交', async () => {
    const order = draftOrder({
      items: [
        item({
          product: { paperMaterialId: 'paper-out-of-stock' },
          paperType: '160g珠光艳闪',
        }),
      ],
      packagingGroups: [
        {
          id: 'pack-1',
          sequence: 1,
          name: '单款',
          mode: OrderPackagingMode.SINGLE_STYLE,
          actualBagCount: 125,
          lines: [{ orderItemId: 'item-1', unitsPerBag: 8 }],
        },
      ],
      shipments: [
        {
          id: 'shipment-1',
          sequence: 1,
          receiverName: '收件人',
          receiverPhone: '13800138000',
          destinationProvince: '上海',
          weightKg: null,
          lines: [{ orderItemId: 'item-1', quantity: 1_000 }],
        },
      ],
    });
    const tx = txFor(order, [
      {
        id: 'paper-out-of-stock',
        name: '160g珠光艳闪',
        normalizedName: '160g珠光艳闪',
        specification: null,
        isActive: true,
        outOfStock: true,
      },
    ]);

    await expect(
      finalizeExternalOrderQuoteInTx(
        tx as unknown as Prisma.TransactionClient,
        'order-1',
        'sales-1',
        NOW,
      ),
    ).rejects.toThrow(
      '第 1 款纸张“160g珠光艳闪”已缺货或停用，请重新选择纸张后再提交',
    );
    expect(mocks.readPublishedSnapshot).not.toHaveBeenCalled();
    expect(mocks.productFindMany).not.toHaveBeenCalled();
    expect(tx.orderItem.update).not.toHaveBeenCalled();
    expect(tx.orderCustomerCharge.upsert).not.toHaveBeenCalled();
  });

  it('通用 CUSTOM 产品按别名与克重唯一解析纸张，停用后失败关闭', async () => {
    const order = draftOrder({
      items: [
        item({
          fig: 7,
          product: { paperMaterialId: null },
          paperType: '莱尼纹',
          paperWeightGsm: 150,
        }),
      ],
    });
    const tx = txFor(order, [
      {
        id: 'legacy-paper',
        name: '150g莱尼纹 / 莱尼纹',
        normalizedName: '150g莱尼纹 / 莱尼纹',
        specification: null,
        isActive: false,
        outOfStock: false,
      },
    ]);

    await expect(
      finalizeExternalOrderQuoteInTx(
        tx as unknown as Prisma.TransactionClient,
        'order-1',
        'sales-1',
        NOW,
        null,
      ),
    ).rejects.toThrow('第 7 款纸张“150g莱尼纹 / 莱尼纹”已缺货或停用');
    expect(tx.$queryRaw).toHaveBeenCalledTimes(1);
    const paperReadSql = (
      tx.$queryRaw.mock.calls[0]![0] as TemplateStringsArray
    ).join('?');
    expect(paperReadSql).not.toMatch(/\bFOR\s+(?:KEY\s+)?(?:SHARE|UPDATE)\b/iu);
    expect(tx.$executeRaw.mock.invocationCallOrder.at(-1)).toBeLessThan(
      tx.$queryRaw.mock.invocationCallOrder[0]!,
    );
    expect(mocks.readPublishedSnapshot).not.toHaveBeenCalled();
    expect(tx.order.update).not.toHaveBeenCalled();
  });

  it('专版手填克重通过纸张复核后由报价处理，其他路线与停用克重仍拒绝', async () => {
    const papers = [
      { id: 'paper-linen-150', name: '150g莱尼纹', normalizedName: '150g莱尼纹', specification: null, isActive: true, outOfStock: false },
      { id: 'paper-linen-180', name: '180g莱尼纹', normalizedName: '180g莱尼纹', specification: null, isActive: false, outOfStock: false },
    ];
    const finalize = (facts: Record<string, unknown>) => {
      const tx = txFor(draftOrder({ items: [item({ product: { paperMaterialId: null }, ...facts })] }), papers);
      return finalizeExternalOrderQuoteInTx(tx as unknown as Prisma.TransactionClient, 'order-1', 'sales-1', NOW, null);
    };
    const custom = { pricingRoute: OrderItemPricingRoute.CUSTOM_SINGLE_FLAT_FOIL };

    mocks.readPublishedSnapshot.mockRejectedValueOnce(new Error('进入报价'));
    await expect(finalize({ ...custom, paperType: '175g莱尼纹', paperWeightGsm: 175 })).rejects.toThrow('进入报价');
    expect(mocks.readPublishedSnapshot).toHaveBeenCalledTimes(1);

    await expect(finalize({ ...custom, paperType: '180g莱尼纹', paperWeightGsm: 180 })).rejects.toThrow('纸张“180g莱尼纹”已缺货或停用');
    await expect(finalize({ ...custom, paperType: '120g莱尼纹', paperWeightGsm: 120 })).rejects.toThrow('请重新选择纸张后再提交');
    await expect(finalize({ ...custom, paperType: '175g客供云纹纸', paperWeightGsm: 175 })).rejects.toThrow('请重新选择纸张后再提交');
    await expect(finalize({ pricingRoute: OrderItemPricingRoute.COLOR_PRINT, paperType: '175g莱尼纹', paperWeightGsm: 175 }))
      .rejects.toThrow('请重新选择纸张后再提交');
    expect(mocks.readPublishedSnapshot).toHaveBeenCalledTimes(1);
  });

  it('草稿改单留下的旧报价不能绕过纸张停用复核', async () => {
    const order = draftOrder({
      processingAmount: '300.00',
      packagingAmount: '25.00',
      totalAmount: '346.30',
      quotedFee: '346.30',
      quotedFeeCompleteness: OrderQuotedFeeCompleteness.COMPLETE,
      quotedPricingRevisionId: 'revision-from-change-request',
      quotedPricingRevision: {
        id: 'revision-from-change-request',
        revision: 2,
        priceVersionLocks: [
          {
            purpose: CustomerPriceBookPurpose.PROCESSING,
            priceBookId: PRICE_VERSION.processing.id,
            priceBookVersion: PRICE_VERSION.processing.version,
            sourceSha256: PRICE_VERSION.processing.sourceSha256,
          },
          {
            purpose: CustomerPriceBookPurpose.LOGISTICS,
            priceBookId: PRICE_VERSION.logistics.id,
            priceBookVersion: PRICE_VERSION.logistics.version,
            sourceSha256: PRICE_VERSION.logistics.sourceSha256,
          },
        ],
      },
      customerCharges: [
        { amount: '41.30', category: { code: 'SHIPPING_FEE' } },
        { amount: '5.00', category: { code: 'PACKING_MATERIAL' } },
      ],
    });
    const tx = txFor(order, [
      {
        id: 'paper-pearl-160',
        name: '160g珠光艳闪',
        normalizedName: '160g珠光艳闪',
        specification: null,
        isActive: false,
        outOfStock: false,
      },
    ]);

    await expect(
      finalizeExternalOrderQuoteInTx(
        tx as unknown as Prisma.TransactionClient,
        'order-1',
        'sales-1',
        NOW,
      ),
    ).rejects.toThrow(/第 1 款纸张.*已缺货或停用/);
    expect(tx.$queryRaw).toHaveBeenCalledTimes(1);
    expect(mocks.readPublishedSnapshot).not.toHaveBeenCalled();
    expect(tx.order.update).not.toHaveBeenCalled();
    expect(tx.orderCustomerCharge.upsert).not.toHaveBeenCalled();
  });

  it.each([OrderStatus.DRAFT, OrderStatus.REJECTED])('%s 工单的烫金颜色停用后在读价目前拒绝提交', async (status) => {
    const blue = { frontFoilColors: ['哑金'], backFoilColors: ['蓝色'], foilColors: ['哑金', '蓝色'] };
    const tx = txFor(draftOrder({ status, items: [item(blue)] }));
    const submit = () => finalizeExternalOrderQuoteInTx(
      tx as unknown as Prisma.TransactionClient, 'order-1', 'sales-1', NOW);
    await expect(submit()).rejects.toThrow('第 1 款：烫金颜色「蓝金」已停用或不可选，请重新选择');
    expect(mocks.readPublishedSnapshot).not.toHaveBeenCalled();
    expect(tx.order.update).not.toHaveBeenCalled();
    expect(tx.orderCustomerCharge.upsert).not.toHaveBeenCalled();
  });

  it('历史已报价工单只读不可变快照，不重跑任何引擎', async () => {
    const order = draftOrder({
      items: [item({ frontFoilColors: ['蓝色'], foilColors: ['蓝色'] })],
      status: OrderStatus.PENDING_FACTORY,
      processingAmount: '300.00',
      packagingAmount: '25.00',
      totalAmount: '346.30',
      quotedFee: '346.30',
      quotedFeeCompleteness: OrderQuotedFeeCompleteness.COMPLETE,
      quotedPricingRevisionId: 'revision-2',
      quotedPricingRevision: {
        id: 'revision-2',
        revision: 2,
        priceVersionLocks: [
          {
            purpose: CustomerPriceBookPurpose.PROCESSING,
            priceBookId: PRICE_VERSION.processing.id,
            priceBookVersion: PRICE_VERSION.processing.version,
            sourceSha256: PRICE_VERSION.processing.sourceSha256,
          },
          {
            purpose: CustomerPriceBookPurpose.LOGISTICS,
            priceBookId: PRICE_VERSION.logistics.id,
            priceBookVersion: PRICE_VERSION.logistics.version,
            sourceSha256: PRICE_VERSION.logistics.sourceSha256,
          },
        ],
      },
      customerCharges: [
        { amount: '41.30', category: { code: 'SHIPPING_FEE' } },
        { amount: '5.00', category: { code: 'PACKING_MATERIAL' } },
        { amount: null, category: { code: 'PLATE_MAKING_FEE' } },
      ],
    });
    const tx = txFor(order);

    const result = await finalizeExternalOrderQuoteInTx(
      tx as unknown as Prisma.TransactionClient,
      'order-1',
      'sales-1',
      NOW,
    );

    expect(result).toMatchObject({
      pricingRevisionId: 'revision-2',
      quotedFee: '346.30',
      logisticsAmount: '46.30',
      reused: true,
    });
    expect(mocks.readPublishedSnapshot).not.toHaveBeenCalled();
    expect(mocks.productFindMany).not.toHaveBeenCalled();
    expect(mocks.foilFindMany).not.toHaveBeenCalled();
    expect(mocks.resolveLogistics).not.toHaveBeenCalled();
    expect(tx.order.update).not.toHaveBeenCalled();
    expect(tx.orderPriceVersionLock.createMany).not.toHaveBeenCalled();
  });
});

describe('重提时保留的整单收费', () => {
  const charge = (overrides: Record<string, unknown>) => ({ id: 'charge-1', businessKey: 'MANUAL:charge-1', status: OrderCustomerChargeStatus.FINAL, amount: '30.00', category: { code: 'OTHER_PACKAGING_FEE' }, ...overrides });
  const submit = async (customerCharges: ReturnType<typeof charge>[]) => {
    const order = draftOrder({ status: OrderStatus.REJECTED, customerCharges });
    const tx = txFor(order);
    const call = (token: string | null) => finalizeExternalOrderQuoteInTx(tx as unknown as Prisma.TransactionClient, order.id, 'sales-1', NOW, token);
    const offered = await call(null).then(() => { throw new Error('应先要求确认最新报价'); }, (error: unknown) => {
      if (error instanceof ExternalOrderQuoteChangedError) return error;
      throw error;
    });
    return { tx, offered, result: await call(offered.quoteToken) };
  };

  it('附加费计入确认金额、合计和核价记录，物流行按新报价重写而不重复计入', async () => {
    const base = await submit([]);
    const stale = charge({ id: 'old-freight', businessKey: 'SHIPMENT:1:SHIPPING_FEE', amount: '99.00', category: { code: 'SHIPPING_FEE' } });
    const { offered, result } = await submit([charge({}), stale, charge({ id: 'removed', businessKey: 'MANUAL:removed', status: OrderCustomerChargeStatus.WAIVED, amount: '0.00' })]);
    expect(new Decimal(result.totalAmount).minus(base.result.totalAmount).toFixed(2)).toBe('30.00');
    expect(offered.quotedFee).toBe(result.totalAmount);
    expect(result.quotedFee).toBe(result.totalAmount);
    expect(offered.quoteToken).not.toBe(base.offered.quoteToken);
    // 随新凭证返回的逐项费用相加等于待确认合计。
    const { quote, otherCharges } = offered.latestFees;
    expect(base.offered.latestFees.otherCharges).toBeNull();
    expect(otherCharges).toEqual({ amount: '30.00', pending: false });
    expect(quote.quoteToken).toBe(offered.quoteToken);
    const details = [...quote.items.map((line) => line.suggestedSubtotal), quote.packaging.suggestedTotal, quote.logistics.suggestedTotal, otherCharges!.amount];
    expect(details.reduce((sum, amount) => sum.plus(amount!), new Decimal(0)).toFixed(2)).toBe(offered.quotedFee);
    expect(mocks.appendRevision).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({
      orderFeeSnapshot: expect.objectContaining({ quotedFee: result.totalAmount }),
      metadata: expect.objectContaining({ knownAmounts: expect.objectContaining({ otherCharges: '30.00' }) }),
    }));
  });

  it('保留的收费仍待核价时，报价标明不含待核款并转管理员确认', async () => {
    const { offered, result } = await submit([charge({ businessKey: 'ORDER:PLATE_MAKING_FEE:PENDING', status: OrderCustomerChargeStatus.PENDING_AMOUNT, amount: null, category: { code: 'PLATE_MAKING_FEE' } })]);
    expect([offered.quotedFeeCompleteness, result.quotedFeeCompleteness]).toEqual([OrderQuotedFeeCompleteness.EXCLUDES_MANUAL_ITEMS, OrderQuotedFeeCompleteness.EXCLUDES_MANUAL_ITEMS]);
    expect(offered.latestFees.otherCharges).toEqual({ amount: '0.00', pending: true });
    expect(mocks.appendRevision).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({ status: 'PENDING_ADMIN_CONFIRMATION' }));
  });

  it('减免可抵扣至加工费为止，超出时说明处理方式且不写入', async () => {
    // 快递 41.30 元、耗材 5.00 元，合计可减免 46.30 元。
    const reduction = (amount: string) => charge({ amount, category: { code: 'APPROVED_ADJUSTMENT' } });
    const { result } = await submit([reduction('-46.30')]);
    expect(result.totalAmount).toBe(result.processingAmount);
    mocks.appendRevision.mockClear();
    await expect(submit([reduction('-46.31')])).rejects.toThrow('请联系管理员调整减免后重新提交');
    expect(mocks.appendRevision).not.toHaveBeenCalled();
  });
});

it.each(['receiverName', 'receiverPhone'])('旧草稿提交前重新验证额外地址 %s', async (field) => {
  const source = draftOrder();
  const order = draftOrder({ shipments: [source.shipments[0], { ...source.shipments[0], id: 'shipment-2', sequence: 2, [field]: null }] });
  const tx = txFor(order);
  await expect(finalizeExternalOrderQuoteInTx(tx as unknown as Prisma.TransactionClient, order.id, 'admin', NOW, null)).rejects.toThrow('地址 2：请填写');
  expect(mocks.appendRevision).not.toHaveBeenCalled();
  expect(tx.order.update).not.toHaveBeenCalled();
});

it('一次性预览 token 只对从未报价的草稿放行，驳回重提必须确认当前管理员价', async () => {
  // The create preview cannot include persisted admin-price snapshots, so its
  // token omits them; the finalizer accepts it on the first submit of a DRAFT.
  // A REJECTED re-submit must not wave through an admin price that changed
  // after the preview was taken.
  const adminItem = item({ orderId: 'order-1', pack: 8, printColorsKnown: true, unitPrice: '0.2000', fixedFee: '0.00', subtotal: '200.00', priceOverrideReason: null, craft: null });
  const singleItemOrder = (extra: Record<string, unknown> = {}, priced = true) => draftOrder({
    items: [priced
      ? { ...adminItem, pricingSnapshot: buildTrustedAdminItemPricingSnapshot({
          previous: null, now: NOW, actorId: 'owner-1', previousPriceRevision: 0,
          item: { ...adminItem, orderId: 'order-1' } as never,
        }) }
      : adminItem],
    packagingGroups: [{ id: 'pack-1', sequence: 1, name: '单款', mode: OrderPackagingMode.SINGLE_STYLE, actualBagCount: 125, lines: [{ orderItemId: 'item-1', unitsPerBag: 8 }] }],
    shipments: [{ id: 'shipment-1', sequence: 1, receiverName: '收件人', receiverPhone: '13800138000', destinationProvince: '上海', weightKg: null, lines: [{ orderItemId: 'item-1', quantity: 1_000 }] }],
    ...extra,
  });

  // Identical pure facts, no admin price: its token is exactly the shape the
  // create preview produces for the admin-priced order.
  const previewShapedToken = await currentQuoteToken(singleItemOrder({}, false));
  expect(previewShapedToken).toBeTruthy();

  const draftOutcome = await finalizeExternalOrderQuoteInTx(
    txFor(singleItemOrder()) as unknown as Prisma.TransactionClient, 'order-1', 'sales-1', NOW, previewShapedToken,
  ).catch((error: unknown) => error);
  expect(draftOutcome).not.toBeInstanceOf(ExternalOrderQuoteChangedError);

  const rejected = singleItemOrder({ status: OrderStatus.REJECTED, quotedPricingRevisionId: 'old-revision' });
  await expect(
    finalizeExternalOrderQuoteInTx(txFor(rejected) as unknown as Prisma.TransactionClient, 'order-1', 'sales-1', NOW, previewShapedToken),
  ).rejects.toBeInstanceOf(ExternalOrderQuoteChangedError);
});

it('rejected orders with a previous quote reprice instead of reusing it', async () => {
  const order = draftOrder({ status: OrderStatus.REJECTED, quotedPricingRevisionId: 'old-revision' });
  const token = await currentQuoteToken(order);
  expect(token).toBeTruthy();
  const tx = txFor(order);
  const result = await finalizeExternalOrderQuoteInTx(tx as unknown as Prisma.TransactionClient, order.id, 'sales-1', NOW, token);
  expect(result.reused).toBe(false);
});

it('管理员议定盒价的前提已变（分货改盒数）时提交不按价目簿改价，沿用已保存单价并转待管理员确认', async () => {
  mocks.readPublishedSnapshot.mockResolvedValue({
    ...CREATE_ORDER_GOLDEN_SNAPSHOT,
    boxing: { redCardEmptyBox: '1.5000', tactileEmptyBox: '1.8000', packingPerBox: '0.5000' },
  });
  const base = draftOrder();
  const agreed = {
    ...base.packagingGroups[0]!, orderId: 'order-1', name: '触感盒混装', mode: OrderPackagingMode.BOX_TACTILE_MIXED,
    lines: [{ orderItemId: 'item-1', unitsPerBag: 4 }, { orderItemId: 'item-2', unitsPerBag: 2 }],
    actualBagCount: 249, unitPrice: '3.0000', subtotal: '747.00', priceOverrideReason: '老客户议价',
  };
  const confirmed = buildTrustedAdminPackagingPricingSnapshot({
    previous: null, now: NOW, actorId: 'owner-1', previousPriceRevision: 0, group: agreed,
  });
  // 分货后盒数 249 → 250：沿用原单价重算小计，管理员确认仍停在 249 盒，不再受信任。
  const order = draftOrder({
    packagingGroups: [{
      ...agreed, actualBagCount: 250, subtotal: '750.00',
      pricingSnapshot: { ...confirmed, pendingReason: '分货改变盒数，请重新确认人工包装单价' },
    }],
  });
  const token = await currentQuoteToken(order);
  const tx = txFor(order);

  const result = await finalizeExternalOrderQuoteInTx(
    tx as unknown as Prisma.TransactionClient, 'order-1', 'sales-1', NOW, token,
  );

  expect(tx.orderPackagingGroup.update).not.toHaveBeenCalled();
  expect(result).toMatchObject({
    packagingAmount: '750.00',
    quotedFeeCompleteness: OrderQuotedFeeCompleteness.EXCLUDES_MANUAL_ITEMS,
  });
  expect(mocks.appendRevision).toHaveBeenCalledWith(
    tx,
    expect.objectContaining({ status: 'PENDING_ADMIN_CONFIRMATION' }),
  );
});

it('分货后不再受信任的议定盒价：确认最新报价的金额、凭证与落库金额使用同一事实', async () => {
  mocks.readPublishedSnapshot.mockResolvedValue({
    ...CREATE_ORDER_GOLDEN_SNAPSHOT,
    boxing: { redCardEmptyBox: '1.5000', tactileEmptyBox: '1.8000', packingPerBox: '0.5000' },
  });
  const base = draftOrder();
  const agreed = {
    ...base.packagingGroups[0]!, orderId: 'order-1', name: '触感盒混装', mode: OrderPackagingMode.BOX_TACTILE_MIXED,
    lines: [{ orderItemId: 'item-1', unitsPerBag: 4 }, { orderItemId: 'item-2', unitsPerBag: 2 }],
    actualBagCount: 249, unitPrice: '3.0000', subtotal: '747.00', priceOverrideReason: '老客户议价',
  };
  const confirmed = buildTrustedAdminPackagingPricingSnapshot({
    previous: null, now: NOW, actorId: 'owner-1', previousPriceRevision: 0, group: agreed,
  });
  const staleGroup = {
    ...agreed, actualBagCount: 250, subtotal: '750.00',
    pricingSnapshot: { ...confirmed, pendingReason: '分货改变盒数，请重新确认人工包装单价' },
  };
  const order = draftOrder({ packagingGroups: [staleGroup] });

  // 第一次提交（无凭证）返回“确认最新报价并提交”所展示的金额与凭证。
  let changed: ExternalOrderQuoteChangedError | null = null;
  try {
    await finalizeExternalOrderQuoteInTx(txFor(order) as unknown as Prisma.TransactionClient, 'order-1', 'sales-1', NOW, null);
  } catch (error) {
    if (!(error instanceof ExternalOrderQuoteChangedError)) throw error;
    changed = error;
  }
  expect(changed).not.toBeNull();
  // 议定价仍待管理员重新确认：确认页不能宣称金额完整。
  expect(changed!.quotedFeeCompleteness).toBe(OrderQuotedFeeCompleteness.EXCLUDES_MANUAL_ITEMS);

  // 第二次提交带回同一凭证，落库金额必须与确认页展示的完全一致。
  const tx = txFor(order);
  const result = await finalizeExternalOrderQuoteInTx(
    tx as unknown as Prisma.TransactionClient, 'order-1', 'sales-1', NOW, changed!.quoteToken,
  );
  expect(result.packagingAmount).toBe('750.00');
  expect(result.quotedFee).toBe(changed!.quotedFee);
  expect(result.totalAmount).toBe(changed!.quotedFee);

  // 议定单价在确认之后被改动时，旧凭证不能再放行。
  const repriced = draftOrder({ packagingGroups: [{ ...staleGroup, unitPrice: '3.2000', subtotal: '800.00' }] });
  await expect(finalizeExternalOrderQuoteInTx(
    txFor(repriced) as unknown as Prisma.TransactionClient, 'order-1', 'sales-1', NOW, changed!.quoteToken,
  )).rejects.toBeInstanceOf(ExternalOrderQuoteChangedError);
});

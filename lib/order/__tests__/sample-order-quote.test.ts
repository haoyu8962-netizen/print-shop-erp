import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CREATE_ORDER_GOLDEN_SNAPSHOT } from '@/lib/price/__tests__/fixtures/create-order-golden-fixtures';
import { createBlankItem } from '../order-item-configuration';

const mocks = vi.hoisted(() => ({ snapshot: vi.fn(), transaction: vi.fn(), papers: vi.fn(), foils: vi.fn(), paperRows: vi.fn(), catalog: vi.fn() }));
vi.mock('@/lib/db', () => ({ db: { $transaction: mocks.transaction } }));
vi.mock('../create-order-published-rule-adapter', () => ({
  readPublishedCreateOrderPriceSnapshot: mocks.snapshot,
}));
vi.mock('../create-order-quote-facts-adapter', async (importOriginal) => ({
  ...await importOriginal<typeof import('../create-order-quote-facts-adapter')>(),
  buildCreateOrderQuoteInputFromCatalog: mocks.catalog,
}));

import { quoteSampleOrder, SampleOrderError } from '../sample-order';

const tx = { $queryRaw: mocks.paperRows, material: {
  findMany: (args: { where?: { category?: unknown } }) =>
    args.where?.category === 'FOIL' ? mocks.foils(args) : mocks.papers(args),
} };
function input(purpose: 'PROOF' | 'SAMPLE_SHIPMENT' = 'PROOF') {
  return {
    purpose, customerRef: null, receiverName: '测试', receiverPhone: '13800000000',
    receiverAddress: '浙江省测试地址', destinationProvince: '浙江', expressCode: null,
    packageRequirement: null, remark: null, isUrgent: false, isSfCollect: false,
    packagingGroups: [], additionalShipments: [],
    items: [{ ...createBlankItem([]), name: '样品', quantity: 2,
      ...(purpose === 'PROOF' ? {
        paperType: '珠光艳闪', paperWeightGsm: 160, specification: '大号封90×165',
        actualWidthMm: 90, actualHeightMm: 165, crafts: ['craft-1'],
      } : {
        pricingRoute: 'MANUAL_QUOTE', crafts: [], frontFoilColors: [],
        backFoilColors: [], foilColors: [], foilTechnique: 'NONE', hasLocalFoil: null, pack: null,
      }),
    }],
  };
}

beforeEach(() => {
  vi.resetAllMocks();
  mocks.transaction.mockImplementation(async (callback: (client: typeof tx) => unknown) => callback(tx));
  mocks.snapshot.mockResolvedValue(CREATE_ORDER_GOLDEN_SNAPSHOT);
  mocks.papers.mockResolvedValue([{
    id: 'paper', name: '珠光艳闪', specification: '160g', isActive: true, outOfStock: false,
  }]);
  mocks.paperRows.mockImplementation(() => mocks.papers.getMockImplementation()!());
  mocks.foils.mockResolvedValue([{ name: '亚金' }]);
});

it('打样报价说明停用的烫金颜色，寄样不核对颜色', async () => {
  mocks.foils.mockResolvedValue([{ name: '红色' }]);
  const result = quoteSampleOrder(input());
  await expect(result).rejects.toBeInstanceOf(SampleOrderError);
  await expect(result).rejects.toThrow('第 1 款：烫金颜色「哑金」已停用或不可选，请重新选择');
  mocks.foils.mockClear();
  await expect(quoteSampleOrder(input('SAMPLE_SHIPMENT'))).resolves.toBeDefined();
  expect(mocks.foils).not.toHaveBeenCalled();
});

describe('proof preview uses the published blank sale gate', () => {
  it('reuses the quoted snapshot within the same transaction for admission', async () => {
    await expect(quoteSampleOrder(input())).resolves.toMatchObject({ total: null, knownTotal: '0.00' });
    expect(mocks.snapshot).toHaveBeenCalledExactlyOnceWith(tx, { now: expect.any(Date) });
    expect(mocks.papers).toHaveBeenCalledOnce();
  });
  it('按提交时的资料核对款式，第 1 个地址的数量为总数减去其他地址', async () => {
    const proof = input();
    await quoteSampleOrder({ ...proof, items: [{ ...proof.items[0]!, quantity: 5 }], additionalShipments: [{
      receiverName: '第二人', receiverPhone: '13900000000', receiverAddress: '广东省测试地址', destinationProvince: '广东', expressCode: null, itemQuantities: [2],
    }] });
    expect(mocks.catalog).toHaveBeenCalledExactlyOnceWith(tx, expect.objectContaining({ shipments: [
      { shipmentKey: '1', province: '浙江', itemQuantities: { 'proof:1:': 3 } },
      { shipmentKey: '2', province: '广东', itemQuantities: { 'proof:1:': 2 } },
    ] }), expect.anything());
  });
  it.each(['missing', 'stopped'])('rejects %s blank prices during preview', async (state) => {
    mocks.snapshot.mockResolvedValue({ ...CREATE_ORDER_GOLDEN_SNAPSHOT,
      partial: { ...CREATE_ORDER_GOLDEN_SNAPSHOT.partial,
        blankUnitPrices: state === 'missing' ? [] : [{
          ...CREATE_ORDER_GOLDEN_SNAPSHOT.partial.blankUnitPrices[0]!, unitPrice: '0',
        }],
      },
    });
    const result = quoteSampleOrder(input());
    await expect(result).rejects.toBeInstanceOf(SampleOrderError);
    await expect(result).rejects.toThrow('未启用');
    expect(mocks.snapshot).toHaveBeenCalledOnce();
    expect(mocks.papers).not.toHaveBeenCalled();
  });
  it('rejects an unavailable paper even with a positive published price', async () => {
    mocks.papers.mockResolvedValue([{
      id: 'paper', name: '珠光艳闪', specification: '160g', isActive: true, outOfStock: true,
    }]);
    await expect(quoteSampleOrder(input())).rejects.toThrow('第 1 款纸张“珠光艳闪”已缺货或停用，请重新选择纸张后再提交');
  });
  it('prices prepaid sample freight at the destination first weight', async () => {
    await expect(quoteSampleOrder(input('SAMPLE_SHIPMENT'))).resolves.toMatchObject({
      shippingAmount: '2.80', packagingAmount: '1.00', total: '3.80', errors: [],
    });
  });
  it('uses the remote first-weight fee rather than a flat default', async () => {
    const remote = { ...input('SAMPLE_SHIPMENT'), destinationProvince: '新疆' };
    await expect(quoteSampleOrder(remote)).resolves.toMatchObject({ shippingAmount: '12.00', total: '13.00' });
  });
  it('keeps freight pending, never free, when the province has no tariff', async () => {
    mocks.snapshot.mockResolvedValue({ ...CREATE_ORDER_GOLDEN_SNAPSHOT,
      orderCharges: { ...CREATE_ORDER_GOLDEN_SNAPSHOT.orderCharges,
        rules: CREATE_ORDER_GOLDEN_SNAPSHOT.orderCharges.rules.filter((rule) => rule.code !== 'ZTO_STANDARD_2_8'),
      },
    });
    await expect(quoteSampleOrder(input('SAMPLE_SHIPMENT'))).resolves.toMatchObject({
      shippingAmount: null, total: null, knownTotal: '1.00',
    });
  });
  it('keeps sample shipment previews independent of blank sale availability', async () => {
    mocks.snapshot.mockResolvedValue({ ...CREATE_ORDER_GOLDEN_SNAPSHOT,
      partial: { ...CREATE_ORDER_GOLDEN_SNAPSHOT.partial, blankUnitPrices: [] },
    });
    await expect(quoteSampleOrder(input('SAMPLE_SHIPMENT'))).resolves.toHaveProperty('quoteToken');
    expect(mocks.papers).not.toHaveBeenCalled();
  });
});

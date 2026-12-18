import { describe, expect, it } from 'vitest';
import { MaterialCategory } from '../../generated/prisma/enums';
import type { InventoryCountMaterialRow } from '../inventory-count';
import {
  buildSubmittedItems,
  countKey,
  listEntriesOutsideRows,
  omitCountKeys,
  parseCountValue,
  pinDisplayedBookQuantities,
  sameBookQuantity,
  summarizeCountDifferences,
  type CountEntry,
} from '../inventory-count-entries';

const material = '白卡纸（M-001）';

function fixtureRow(
  overrides: Partial<InventoryCountMaterialRow> = {},
): InventoryCountMaterialRow {
  return {
    id: 'mat1',
    code: 'M-001',
    name: '白卡纸',
    category: MaterialCategory.PAPER,
    specification: null,
    unit: '张',
    currentStock: '5.00',
    safetyStock: null,
    isActive: true,
    locations: [
      {
        id: 'stock1',
        locationId: 'loc1',
        warehouseCode: 'WH01',
        warehouseName: '默认仓库',
        locationCode: 'A01',
        locationName: 'A货架',
        currentStock: '5.00',
      },
    ],
    ...overrides,
  };
}

describe('buildSubmittedItems', () => {
  it('账面数在首次展示就钉住，首次录入前的刷新不得推进基线', () => {
    const firstDisplay = [fixtureRow()];
    const snapshots = pinDisplayedBookQuantities({}, firstDisplay);
    const refreshed = [
      fixtureRow({
        locations: [{ ...fixtureRow().locations[0]!, currentStock: '20.00' }],
      }),
    ];
    const afterRefresh = pinDisplayedBookQuantities(snapshots, refreshed);

    expect(afterRefresh['mat1:loc1']).toBe('5.00');
    expect(
      buildSubmittedItems(refreshed, {
        'mat1:loc1': { value: '8', book: afterRefresh['mat1:loc1']!, material },
      })[0],
    ).toEqual({
      materialId: 'mat1',
      locationId: 'loc1',
      bookQuantity: '5.00',
      countedQuantity: '8.00',
    });
  });

  it('回传的是录入那一刻钉住的账面数，而不是刷新后的最新值', () => {
    const rows = [fixtureRow()];
    // 操作员在账面数还是 5.00 时录入 8；之后点了刷新，页面显示的账面数变成 2.00
    const counts: Record<string, CountEntry> = {
      'mat1:loc1': { value: '8', book: '5.00', material },
    };
    const refreshed = [
      fixtureRow({
        locations: [{ ...fixtureRow().locations[0]!, currentStock: '2.00' }],
      }),
    ];

    expect(buildSubmittedItems(rows, counts)).toEqual([
      {
        materialId: 'mat1',
        locationId: 'loc1',
        bookQuantity: '5.00',
        countedQuantity: '8.00',
      },
    ]);
    // 刷新只换了显示值，钉住的账面数一个字都不能变——否则服务端 CAS 恒等成立，
    // 守卫等于没装。
    expect(buildSubmittedItems(refreshed, counts)[0]!.bookQuantity).toBe('5.00');
  });

  it('未录入和录入了非法值的行都不提交', () => {
    const rows = [
      fixtureRow({
        locations: [
          { ...fixtureRow().locations[0]! },
          {
            id: 'stock2',
            locationId: 'loc2',
            warehouseCode: 'WH01',
            warehouseName: '默认仓库',
            locationCode: 'A02',
            locationName: 'B货架',
            currentStock: '3.00',
          },
        ],
      }),
    ];

    expect(
      buildSubmittedItems(rows, {
        'mat1:loc2': { value: 'abc', book: '3.00', material },
      }),
    ).toEqual([]);
    expect(buildSubmittedItems(rows, {})).toEqual([]);
  });

  it('填写后被停用的物料不进入提交', () => {
    expect(
      buildSubmittedItems([fixtureRow({ isActive: false })], {
        'mat1:loc1': { value: '8', book: '5.00', material },
      }),
    ).toEqual([]);
  });

  it('实盘数 0 会提交（全部盘亏），不被当成未录入', () => {
    const items = buildSubmittedItems([fixtureRow()], {
      'mat1:loc1': { value: '0', book: '5.00', material },
    });
    expect(items).toHaveLength(1);
    expect(items[0]!.countedQuantity).toBe('0.00');
  });
});

describe('分批提交', () => {
  const kept: CountEntry = { value: '9', book: '10.00', material: '牛皮纸（M-002）' };
  const counts: Record<string, CountEntry> = {
    'mat1:loc1': { value: '8', book: '5.00', material },
    'mat2:loc1': kept,
  };

  it('不在当前表格中的录入单独列出，不进入本次提交', () => {
    expect(listEntriesOutsideRows([fixtureRow()], counts)).toEqual([kept]);
    expect(listEntriesOutsideRows([fixtureRow()], { 'mat1:loc1': counts['mat1:loc1']! })).toEqual([]);
    expect(buildSubmittedItems([fixtureRow()], counts).map((item) => item.materialId)).toEqual(['mat1']);
  });

  it('只去掉指定的行，其余录入和账面数不变', () => {
    expect(omitCountKeys(counts, new Set(['mat1:loc1', '不存在']))).toEqual({ 'mat2:loc1': kept });
  });
});

describe('parseCountValue', () => {
  it.each([
    ['', null],
    ['   ', null],
    ['abc', null],
    ['-1', null],
    ['1.234', null],
    ['12.', 12],
    ['0', 0],
    ['8.50', 8.5],
  ])('parseCountValue(%j) === %j', (raw, expected) => {
    expect(parseCountValue(raw)).toBe(expected);
  });
});

describe('sameBookQuantity', () => {
  it('按数值比较，"5" 与 "5.00" 是同一个账面数', () => {
    expect(sameBookQuantity('5', '5.00')).toBe(true);
    expect(sameBookQuantity('5.00', '5.01')).toBe(false);
  });
});

describe('countKey', () => {
  it('和服务端 staleKeys 的形状一致', () => {
    expect(countKey('mat1', 'loc1')).toBe('mat1:loc1');
  });
});

describe('summarizeCountDifferences', () => {
  const location = fixtureRow().locations[0]!;
  const paper = fixtureRow({ id: 'paper', unit: '张', locations: [{ ...location, currentStock: '20.00' }] });
  const film = fixtureRow({ id: 'film', unit: '卷', locations: [{ ...location, currentStock: '20.00' }] });
  const card = fixtureRow({ id: 'card', unit: '张', locations: [{ ...location, currentStock: '0.10' }] });
  const entry = (value: string, book = '20.00'): CountEntry => ({ value, book, material });

  it('盘盈和盘亏按单位分别合计，不同单位不相加，相同单位按分精确相加', () => {
    const rows = [paper, film, card];
    const snapshots = pinDisplayedBookQuantities({}, rows);
    expect(summarizeCountDifferences(rows, {
      'paper:loc1': entry('10'),
      'film:loc1': entry('18'),
      'card:loc1': entry('0.3', '0.10'),
    }, snapshots)).toEqual({
      changed: 3,
      surplus: [{ unit: '张', quantity: '0.20' }],
      shortage: [{ unit: '卷', quantity: '2.00' }, { unit: '张', quantity: '10.00' }],
    });
  });

  it('未填写、与账面相同或停用物料的行不计入差异，账面数以首次展示为准', () => {
    const snapshots = pinDisplayedBookQuantities({}, [paper, film]);
    const refreshed = [
      { ...paper, locations: [{ ...location, currentStock: '25.00' }] },
      { ...film, isActive: false },
    ];
    expect(summarizeCountDifferences(refreshed, {
      'paper:loc1': entry('20'),
      'film:loc1': entry('5'),
    }, snapshots)).toEqual({ changed: 0, surplus: [], shortage: [] });
  });
});

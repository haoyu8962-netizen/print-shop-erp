import Decimal from 'decimal.js';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { MaterialCategory } from '../../generated/prisma/enums';

const { dbMock } = vi.hoisted(() => ({
  dbMock: {
    material: {
      findMany: vi.fn(),
    },
    $queryRaw: vi.fn(),
  },
}));
vi.mock('server-only', () => ({}));
vi.mock('@/lib/db', () => ({ db: dbMock }));

import { analyticsCsv } from '../analytics/export';
import { parseAnalyticsFilters } from '../analytics/filters';
import { inventoryReport } from '../analytics/inventory';
import type { AnalyticsTx } from '../analytics/queries';
import { getMaterialInventoryDashboard } from '../material-inventory';

beforeEach(() => {
  dbMock.material.findMany.mockReset();
  dbMock.$queryRaw.mockReset();
});

describe('getMaterialInventoryDashboard', () => {
  it('combines material facts with pg_ivm movement summaries', async () => {
    dbMock.material.findMany.mockResolvedValue([
      {
        id: 'm1',
        code: 'PAPER-A',
        name: '铜版纸',
        category: MaterialCategory.PAPER,
        specification: '100x200',
        unit: '张',
        currentStock: new Decimal('5.00'),
        safetyStock: new Decimal('10.00'),
        averageCost: new Decimal('2.5000'),
        isActive: true,
      },
    ]);
    dbMock.$queryRaw
      .mockResolvedValueOnce([
        {
          materialId: 'm1',
          transactionCount: 3,
          totalIn: new Decimal('20.00'),
          totalOut: new Decimal('15.00'),
          netQuantity: new Decimal('5.00'),
        },
      ])
      .mockResolvedValueOnce([
        {
          materialId: 'm1',
          shanghaiDate: '2026-06-28',
          transactionCount: 2,
          totalIn: new Decimal('8.00'),
          totalOut: new Decimal('1.50'),
          netQuantity: new Decimal('6.50'),
        },
      ]);

    const result = await getMaterialInventoryDashboard(
      new Date('2026-06-28T06:00:00Z'),
    );

    expect(dbMock.material.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        orderBy: [{ isActive: 'desc' }, { category: 'asc' }, { name: 'asc' }],
      }),
    );
    expect(result.date).toBe('2026-06-28');
    expect(result.rows[0]).toMatchObject({
      id: 'm1',
      code: 'PAPER-A',
      currentStock: '5.00',
      safetyStock: '10.00',
      averageCost: '2.5000',
      stockValue: '12.50',
      isBelowSafetyStock: true,
      transactionCount: 3,
      totalIn: '20.00',
      totalOut: '15.00',
      netQuantity: '5.00',
      todayTransactionCount: 2,
      todayIn: '8.00',
      todayOut: '1.50',
      todayNetQuantity: '6.50',
    });
    expect(result.lowStockRows).toHaveLength(1);
    expect(result.totals).toEqual({
      materialCount: 1,
      activeMaterialCount: 1,
      lowStockCount: 1,
      stockValue: '12.50',
      missingCostCount: 0,
      todayIn: [{ unit: '张', quantity: '8.00' }],
      todayOut: [{ unit: '张', quantity: '1.50' }],
    });
  });

  it('defaults movement fields to zero when a material has no transactions', async () => {
    dbMock.material.findMany.mockResolvedValue([
      {
        id: 'm2',
        code: 'FOIL-A',
        name: '金色烫金纸',
        category: MaterialCategory.FOIL,
        specification: null,
        unit: '卷',
        currentStock: new Decimal('3.00'),
        safetyStock: null,
        averageCost: null,
        isActive: false,
      },
    ]);
    dbMock.$queryRaw.mockResolvedValueOnce([]).mockResolvedValueOnce([]);

    const result = await getMaterialInventoryDashboard(
      new Date('2026-06-28T06:00:00Z'),
    );

    expect(result.rows[0]).toMatchObject({
      currentStock: '3.00',
      safetyStock: null,
      averageCost: null,
      stockValue: null,
      isBelowSafetyStock: false,
      transactionCount: 0,
      totalIn: '0.00',
      totalOut: '0.00',
      netQuantity: '0.00',
      todayTransactionCount: 0,
      todayIn: '0.00',
      todayOut: '0.00',
      todayNetQuantity: '0.00',
    });
    expect(result.totals).toMatchObject({
      materialCount: 1,
      activeMaterialCount: 0,
      lowStockCount: 0,
      stockValue: null,
      missingCostCount: 1,
      todayIn: [],
      todayOut: [],
    });
  });

  it.each([
    { title: '部分物料缺参考成本时合计已知金额并统计缺少的种数', stocks: [['5.00', '2.5000'], ['3.00', null], ['4.00', null]], stockValue: '12.50', missingCostCount: 2 },
    { title: '有库存的物料都缺参考成本时，没有库存的物料不会让合计变成 0', stocks: [['3.00', null], ['0.00', '2.5000']], stockValue: null, missingCostCount: 1 },
    { title: '参考成本录为 0 属于已知金额', stocks: [['3.00', '0.0000']], stockValue: '0.00', missingCostCount: 0 },
    { title: '没有库存时金额就是 0，不要求补参考成本', stocks: [['0.00', null]], stockValue: '0.00', missingCostCount: 0 },
  ] as const)('$title', async ({ stocks, stockValue, missingCostCount }) => {
    dbMock.material.findMany.mockResolvedValue(stocks.map(([currentStock, averageCost], index) => ({
      id: `m${index}`, code: `M-${index}`, name: `物料${index}`, category: MaterialCategory.OTHER, specification: null, unit: '个',
      currentStock: new Decimal(currentStock), safetyStock: null, averageCost: averageCost === null ? null : new Decimal(averageCost), isActive: true,
    })));
    dbMock.$queryRaw.mockResolvedValueOnce([]).mockResolvedValueOnce([]);

    const { totals } = await getMaterialInventoryDashboard(new Date('2026-06-28T06:00:00Z'));
    expect(totals).toMatchObject({ stockValue, missingCostCount });
  });

  it('每行先取到分再合计，合计等于所列各行之和，与经营分析的明细、合计和导出相同', async () => {
    const stocks = [['1.00', '0.0050'], ['1.00', '0.0050'], ['3.33', '0.0150'], ['0.01', '0.4900'], ['2.00', '1.2500']]
      .map(([currentStock, averageCost], index) => ({
        id: `m${index}`, code: `M-${index}`, name: `物料${index}`, category: MaterialCategory.OTHER, specification: null, unit: '个',
        currentStock: new Decimal(currentStock!), safetyStock: null, averageCost: new Decimal(averageCost!), isActive: true,
      }));
    dbMock.material.findMany.mockResolvedValue(stocks);
    dbMock.$queryRaw.mockResolvedValueOnce([]).mockResolvedValueOnce([]);
    const { rows, totals } = await getMaterialInventoryDashboard(new Date('2026-06-28T06:00:00Z'));
    const values = rows.map((row) => row.stockValue);
    expect(values).toEqual(['0.01', '0.01', '0.05', '0.00', '2.50']);
    expect(totals.stockValue).toBe('2.57');

    const empty = { count: vi.fn().mockResolvedValue(0), findMany: vi.fn().mockResolvedValue([]) };
    const client = {
      purchaseOrderItem: empty, purchaseReceiptItem: empty,
      material: { count: vi.fn().mockResolvedValue(stocks.length), findMany: vi.fn().mockResolvedValue(stocks) },
    } as unknown as AnalyticsTx;
    const filters = parseAnalyticsFilters({ view: 'inventory', inventoryKind: 'stock' });
    const report = await inventoryReport(client, filters);
    expect(report.details.rows.map((row) => row[6]!.value)).toEqual(values);
    expect(report.metrics.find((metric) => metric.label === '当前库存参考金额')!.value).toBe(totals.stockValue);
    expect(analyticsCsv(report, filters)).toContain(`"当前库存参考金额","${totals.stockValue}"`);
  });

  it('库存等于安全库存（含两者都为 0）不算低库存，与经营分析和出库提醒的严格小于一致', async () => {
    const stocks = [
      ['1.00', '1.00'],
      ['0.00', '0.00'],
      ['0.99', '1.00'],
      ['2.00', null],
    ].map(([currentStock, safetyStock], index) => ({
      id: `m${index}`, code: `M-${index}`, name: `物料${index}`, category: MaterialCategory.OTHER, specification: null, unit: '个',
      currentStock: new Decimal(currentStock!), safetyStock: safetyStock === null ? null : new Decimal(safetyStock!), averageCost: null, isActive: true,
    }));
    dbMock.material.findMany.mockResolvedValue(stocks);
    dbMock.$queryRaw.mockResolvedValueOnce([]).mockResolvedValueOnce([]);

    const result = await getMaterialInventoryDashboard(new Date('2026-06-28T06:00:00Z'));
    expect(result.rows.map((row) => row.isBelowSafetyStock)).toEqual([false, false, true, false]);
    expect(result.lowStockRows.map((row) => row.id)).toEqual(['m2']);
    expect(result.totals.lowStockCount).toBe(1);

    const empty = { count: vi.fn().mockResolvedValue(0), findMany: vi.fn().mockResolvedValue([]) };
    const client = {
      purchaseOrderItem: empty, purchaseReceiptItem: empty,
      material: { count: vi.fn().mockResolvedValue(stocks.length), findMany: vi.fn().mockResolvedValue(stocks) },
    } as unknown as AnalyticsTx;
    const report = await inventoryReport(client, parseAnalyticsFilters({ view: 'inventory', inventoryKind: 'stock' }));
    expect(report.metrics.find((metric) => metric.label === '低于安全库存')!.value).toBe(String(result.totals.lowStockCount));
  });

  it('今日入库和出库按计量单位分别合计，不同单位不相加', async () => {
    const units = ['个', '箱', '个'];
    dbMock.material.findMany.mockResolvedValue(units.map((unit, index) => ({
      id: `m${index}`, code: `M-${index}`, name: `物料${index}`, category: MaterialCategory.OTHER, specification: null, unit,
      currentStock: new Decimal('5.00'), safetyStock: null, averageCost: null, isActive: true,
    })));
    dbMock.$queryRaw.mockResolvedValueOnce([]).mockResolvedValueOnce([
      { materialId: 'm0', shanghaiDate: '2026-06-28', transactionCount: 1, totalIn: new Decimal('1.00'), totalOut: new Decimal('0.00'), netQuantity: new Decimal('1.00') },
      { materialId: 'm1', shanghaiDate: '2026-06-28', transactionCount: 2, totalIn: new Decimal('1.00'), totalOut: new Decimal('0.50'), netQuantity: new Decimal('0.50') },
      { materialId: 'm2', shanghaiDate: '2026-06-28', transactionCount: 1, totalIn: new Decimal('2.00'), totalOut: new Decimal('0.00'), netQuantity: new Decimal('2.00') },
    ]);

    const { totals } = await getMaterialInventoryDashboard(new Date('2026-06-28T06:00:00Z'));
    expect(totals.todayIn).toEqual([
      { unit: '个', quantity: '3.00' },
      { unit: '箱', quantity: '1.00' },
    ]);
    expect(totals.todayOut).toEqual([{ unit: '箱', quantity: '0.50' }]);
  });

  it('filters material facts by q across code, name, specification, unit, and pinyin', async () => {
    dbMock.material.findMany.mockResolvedValue([]);
    dbMock.$queryRaw.mockResolvedValueOnce([]).mockResolvedValueOnce([]);

    await getMaterialInventoryDashboard(
      new Date('2026-06-28T06:00:00Z'),
      { q: ' 铜版纸 ' },
    );

    expect(dbMock.material.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          OR: [
            { code: { contains: '铜版纸', mode: 'insensitive' } },
            { name: { contains: '铜版纸', mode: 'insensitive' } },
            { specification: { contains: '铜版纸', mode: 'insensitive' } },
            { unit: { contains: '铜版纸', mode: 'insensitive' } },
            { searchPinyin: { contains: '铜版纸', mode: 'insensitive' } },
            { searchPinyinInitials: { contains: '铜版纸', mode: 'insensitive' } },
          ],
        },
      }),
    );
  });

  it('sorts searched materials by relevance before computing low-stock rows', async () => {
    const base = {
      category: MaterialCategory.PAPER,
      specification: null,
      unit: '张',
      searchPinyin: null,
      searchPinyinInitials: null,
      currentStock: new Decimal('1.00'),
      safetyStock: new Decimal('2.00'),
      averageCost: null,
      isActive: true,
    };
    dbMock.material.findMany.mockResolvedValue([
      { ...base, id: 'contains', code: 'M1', name: '进口铜版纸' },
      { ...base, id: 'exact', code: 'M2', name: '铜版纸' },
      { ...base, id: 'prefix', code: 'M3', name: '铜版纸 100g' },
    ]);
    dbMock.$queryRaw.mockResolvedValueOnce([]).mockResolvedValueOnce([]);

    const result = await getMaterialInventoryDashboard(
      new Date('2026-06-28T06:00:00Z'),
      { q: '铜版纸' },
    );

    expect(result.rows.map((row) => row.id)).toEqual([
      'exact',
      'prefix',
      'contains',
    ]);
    expect(result.lowStockRows.map((row) => row.id)).toEqual([
      'exact',
      'prefix',
      'contains',
    ]);
  });
});

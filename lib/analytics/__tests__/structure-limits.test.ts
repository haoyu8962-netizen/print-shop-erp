import { expect, it, vi } from 'vitest';
import type { AnalyticsTx } from '../queries';
import { AnalyticsInputError, parseAnalyticsFilters } from '../filters';
import { readStructureCsv, readStructureReport } from '../structure';
import { analyticsCsv } from '../export';
import { AnalyticsCapacityError } from '../structure-queue';

vi.mock('server-only', () => ({}));

const filters = parseAnalyticsFilters({ view: 'structure', from: '2026-11-01', to: '2026-11-30' });

function source(orders: number, count: number, specifications = 0) {
  const summary = { dimension: 'summary', key: '', orders: BigInt(orders), count: BigInt(count), quantity: BigInt(count) };
  const groups = specifications ? [{ ...summary, dimension: 'specification', key: 'A', count: BigInt(specifications) }] : [];
  const query = vi.fn().mockResolvedValueOnce([summary, ...groups]).mockResolvedValue([]);
  const execute = vi.fn().mockResolvedValue(0);
  return {
    tx: { craft: { findMany: vi.fn().mockResolvedValue([]) }, $queryRaw: query, $executeRaw: execute } as unknown as AnalyticsTx,
    execute, query,
  };
}

it('分批读取 7,500 张工单的 150,000 款，导出的 CSV 包含所有明细', async () => {
  const { tx, query } = source(7_500, 150_000);
  const item = { craft: 'FULL', crafts: [], paperType: '纸', specification: 'A', quantity: 1 };
  for (let start = 0; start < 150_000; start += 4096) {
    query.mockResolvedValueOnce(Array.from({ length: Math.min(4096, 150_000 - start) }, (_, index) => {
      const id = Math.floor((start + index) / 20);
      return { ...item, orderId: 'o' + id, orderNo: 'N' + id };
    }));
  }
  const report = await readStructureReport(tx, filters, true);
  expect(report.details.rows).toHaveLength(150_000);
  const csv = analyticsCsv(report, filters);
  expect(csv.split('\r\n').length).toBeGreaterThan(150_000);
  expect(csv.split('"N7499"')).toHaveLength(21);
});

it.each([[100_001, 100_001], [70_000, 500_001]])('工单 %i 张、款式 %i 条时提示缩小范围，不读取部分明细', async (orders, count) => {
  for (const download of [true, false]) {
    const { tx, execute, query } = source(orders, count);
    await expect(download ? readStructureCsv(tx, filters) : readStructureReport(tx, filters, false))
      .rejects.toThrow('请缩短日期范围或增加筛选条件');
    expect(query).toHaveBeenCalledTimes(1);
    expect(execute).not.toHaveBeenCalled();
  }
});

it('到达上限时可浏览，超出分组限制只拒绝完整导出', async () => {
  const page = await readStructureReport(source(100_000, 500_000, 30_001).tx, filters, false);
  expect(page.total).toBe(500_000);
  expect(page.tables[2].totalRows).toBe(30_001);
  const { tx, execute } = source(100_000, 500_000, 30_001);
  await expect(readStructureCsv(tx, filters)).rejects.toBeInstanceOf(AnalyticsInputError);
  expect(execute).not.toHaveBeenCalled();
});

it('读取的明细少于汇总时终止下载', async () => {
  const { tx, execute } = source(2, 4);
  await expect(readStructureCsv(tx, filters)).rejects.toThrow('导出款式数量与汇总不一致');
  expect(execute).toHaveBeenCalledTimes(2);
});

it('取消下载会在开始汇总、打开游标或继续读取下一批之前停止查询', async () => {
  for (const phase of ['before', 'summary', 'batch']) {
    const { tx, execute, query } = source(1, 1);
    const controller = new AbortController();
    if (phase === 'before') controller.abort();
    if (phase === 'summary') query.mockReset().mockImplementationOnce(() => {
      controller.abort();
      return [{ dimension: 'summary', orders: BigInt(1), count: BigInt(1), quantity: BigInt(1) }];
    });
    if (phase === 'batch') query.mockImplementationOnce(() => {
      controller.abort();
      return [{}];
    });
    await expect(readStructureCsv(tx, filters, controller.signal)).rejects.toBeInstanceOf(AnalyticsCapacityError);
    expect(query).toHaveBeenCalledTimes(phase === 'before' ? 0 : phase === 'summary' ? 1 : 2);
    expect(execute).toHaveBeenCalledTimes(phase === 'batch' ? 1 : 0);
  }
});

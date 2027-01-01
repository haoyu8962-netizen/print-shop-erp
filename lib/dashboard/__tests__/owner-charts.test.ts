import { describe, it, expect, vi, beforeEach } from 'vitest';

const { dbMock } = vi.hoisted(() => {
  const mock = {
    order: { groupBy: vi.fn() },
    user: { findMany: vi.fn() },
    $queryRaw: vi.fn(),
  };
  return { dbMock: mock };
});
vi.mock('@/lib/db', () => ({ db: dbMock }));

import {
  getCategoryDistribution,
  getProductionTrend,
  getSalesRanking,
} from '../owner-charts';

beforeEach(() => {
  dbMock.order.groupBy.mockReset();
  dbMock.user.findMany.mockReset();
  dbMock.$queryRaw.mockReset();
});

describe('getProductionTrend', () => {
  it('空 raw query → 30 个连续日 + count 全 0', async () => {
    dbMock.$queryRaw.mockResolvedValue([]);
    const r = await getProductionTrend(new Date('2026-04-25T08:00:00Z'));
    expect(r).toHaveLength(30);
    expect(r.every((p) => p.count === 0)).toBe(true);
    // 末日 = today (Shanghai 2026-04-25)
    expect(r[r.length - 1]!.day).toBe('2026-04-25');
    // 首日 = today - 29d
    expect(r[0]!.day).toBe('2026-03-27');
    // 日期连续递增
    for (let i = 1; i < r.length; i++) {
      const prev = new Date(r[i - 1]!.day);
      const curr = new Date(r[i]!.day);
      expect(curr.getTime() - prev.getTime()).toBe(24 * 60 * 60 * 1000);
    }
  });

  it('部分日期有数据 → 中间空白日补 0', async () => {
    dbMock.$queryRaw.mockResolvedValue([
      { day: '2026-04-20', count: BigInt(3) },
      { day: '2026-04-23', count: BigInt(5) },
      { day: '2026-04-25', count: BigInt(1) },
    ]);
    const r = await getProductionTrend(new Date('2026-04-25T08:00:00Z'));
    expect(r).toHaveLength(30);
    const byDay = new Map(r.map((p) => [p.day, p.count]));
    expect(byDay.get('2026-04-20')).toBe(3);
    expect(byDay.get('2026-04-21')).toBe(0); // 中间空白
    expect(byDay.get('2026-04-22')).toBe(0);
    expect(byDay.get('2026-04-23')).toBe(5);
    expect(byDay.get('2026-04-24')).toBe(0);
    expect(byDay.get('2026-04-25')).toBe(1);
  });

  it('raw query 以 completedAt 为完工事实并只排除 CANCELLED', async () => {
    dbMock.$queryRaw.mockResolvedValue([]);
    await getProductionTrend(new Date('2026-04-25T08:00:00Z'));
    // Tagged template — prisma.$queryRaw`...` 即 strings + values
    // 数组。把 strings join 起来检查 SQL fragment。
    const call = dbMock.$queryRaw.mock.calls[0];
    const strings = call[0] as TemplateStringsArray;
    const sql = Array.from(strings).join(' ');
    expect(sql).toContain('AT TIME ZONE');
    expect(sql).toContain("'Asia/Shanghai'");
    expect(sql).toContain('"completedAt" >=');
    expect(sql).toContain('"completedAt" <');
    expect(sql).toContain("status != 'CANCELLED'");
    expect(sql).not.toContain('status IN');
  });

  it('raw query 走两层 AT TIME ZONE（UTC → Shanghai）防 PG 时区陷阱（round 100 high）', async () => {
    dbMock.$queryRaw.mockResolvedValue([]);
    await getProductionTrend(new Date('2026-04-25T08:00:00Z'));
    const call = dbMock.$queryRaw.mock.calls[0];
    const strings = call[0] as TemplateStringsArray;
    const sql = Array.from(strings).join(' ');
    // 必须先 UTC 后 Shanghai —— 单层 'Asia/Shanghai' 会被 PG 当成
    // "naked timestamp 已经在 Shanghai" 处理，方向反。
    expect(sql).toContain("AT TIME ZONE 'UTC'");
    expect(sql).toContain("AT TIME ZONE 'Asia/Shanghai'");
    expect(sql.indexOf("'UTC'")).toBeLessThan(sql.indexOf("'Asia/Shanghai'"));
  });

  it('count: bigint → number 转换', async () => {
    dbMock.$queryRaw.mockResolvedValue([
      { day: '2026-04-25', count: BigInt(42) },
    ]);
    const r = await getProductionTrend(new Date('2026-04-25T08:00:00Z'));
    const today = r.find((p) => p.day === '2026-04-25');
    expect(today?.count).toBe(42);
    expect(typeof today?.count).toBe('number');
  });
});

describe('getSalesRanking', () => {
  it('空 → []', async () => {
    dbMock.order.groupBy.mockResolvedValue([]);
    const r = await getSalesRanking(new Date('2026-04-25T08:00:00Z'));
    expect(r).toEqual([]);
    // 没 user 要查
    expect(dbMock.user.findMany).not.toHaveBeenCalled();
  });

  it('groupBy where 包含本月范围 + status≠CANCELLED + processingAmount>0', async () => {
    dbMock.order.groupBy.mockResolvedValue([]);
    await getSalesRanking(new Date('2026-04-25T08:00:00Z'));
    const args = dbMock.order.groupBy.mock.calls[0][0];
    expect(args.where.status).toEqual({ not: 'CANCELLED' });
    expect(args.where.processingAmount).toEqual({ gt: 0 });
    expect(args.where).not.toHaveProperty('totalAmount');
    // 本月窗口
    expect((args.where.submittedAt.gte as Date).toISOString()).toBe(
      '2026-03-31T16:00:00.000Z',
    );
    expect((args.where.submittedAt.lt as Date).toISOString()).toBe(
      '2026-04-30T16:00:00.000Z',
    );
    expect(args.take).toBe(10);
  });

  it('排序按 _sum.processingAmount desc，快递与包材不抬高销售业绩', async () => {
    dbMock.order.groupBy.mockResolvedValue([]);
    await getSalesRanking(new Date('2026-04-25T08:00:00Z'));
    const args = dbMock.order.groupBy.mock.calls[0][0];
    expect(args._sum).toEqual({ processingAmount: true });
    expect(args.orderBy).toEqual({ _sum: { processingAmount: 'desc' } });
  });

  it('Top 排序保持 + role / displayName 拼回', async () => {
    dbMock.order.groupBy.mockResolvedValue([
      {
        submitterId: 'u-sales',
        _sum: { processingAmount: '5000.00' },
        _count: { _all: 3 },
      },
      {
        submitterId: 'u-cs',
        _sum: { processingAmount: '3000.00' },
        _count: { _all: 2 },
      },
    ]);
    dbMock.user.findMany.mockResolvedValue([
      { id: 'u-sales', displayName: '张销售', role: 'SALES' },
      { id: 'u-cs', displayName: '李管理员', role: 'ADMIN' },
    ]);
    const r = await getSalesRanking(new Date('2026-04-25T08:00:00Z'));
    expect(r).toHaveLength(2);
    expect(r[0]).toEqual({
      userId: 'u-sales',
      displayName: '张销售',
      role: 'SALES',
      totalAmount: '5000.00',
      orderCount: 3,
    });
    expect(r[1]!.role).toBe('ADMIN');
  });

  it('user 查不到 → 该行被过滤', async () => {
    dbMock.order.groupBy.mockResolvedValue([
      {
        submitterId: 'u-ghost',
        _sum: { processingAmount: '100.00' },
        _count: { _all: 1 },
      },
      {
        submitterId: 'u-sales',
        _sum: { processingAmount: '5000.00' },
        _count: { _all: 3 },
      },
    ]);
    dbMock.user.findMany.mockResolvedValue([
      { id: 'u-sales', displayName: '张销售', role: 'SALES' },
    ]);
    const r = await getSalesRanking(new Date('2026-04-25T08:00:00Z'));
    expect(r).toHaveLength(1);
    expect(r[0]!.userId).toBe('u-sales');
  });

  it('_sum.processingAmount = null 安全兜底（极端 NULL 行）→ 不上榜', async () => {
    dbMock.order.groupBy.mockResolvedValue([
      {
        submitterId: 'u-edge',
        _sum: { processingAmount: null },
        _count: { _all: 0 },
      },
    ]);
    dbMock.user.findMany.mockResolvedValue([
      { id: 'u-edge', displayName: 'Ghost', role: 'SALES' },
    ]);
    const r = await getSalesRanking(new Date('2026-04-25T08:00:00Z'));
    expect(r).toEqual([]);
  });

  it('跨年 12 月 → 下月窗口 = 次年 1 月', async () => {
    dbMock.order.groupBy.mockResolvedValue([]);
    await getSalesRanking(new Date('2026-12-15T08:00:00Z'));
    const args = dbMock.order.groupBy.mock.calls[0][0];
    expect((args.where.submittedAt.gte as Date).toISOString()).toBe(
      '2026-11-30T16:00:00.000Z', // 12-01 Shanghai
    );
    expect((args.where.submittedAt.lt as Date).toISOString()).toBe(
      '2026-12-31T16:00:00.000Z', // 2027-01-01 Shanghai
    );
  });
});

describe('getCategoryDistribution', () => {
  it('空 → []', async () => {
    dbMock.$queryRaw.mockResolvedValue([]);
    const r = await getCategoryDistribution(new Date('2026-04-25T08:00:00Z'));
    expect(r).toEqual([]);
  });

  const line = (count: number, pricingRoute: string, category: string | null = null, purpose = 'STANDARD') =>
    ({ purpose, items: [{ pricingRoute, category }], count: BigInt(count) });

  it('同名产品线合并，按工单数从多到少排列，数量转为 number', async () => {
    dbMock.$queryRaw.mockResolvedValue([
      line(1, 'MANUAL_QUOTE'),
      line(2, 'COLOR_PRINT', 'COLOR_PRINT'),
      line(5, 'STOCK_BLANK'),
      line(1, 'MANUAL_QUOTE', 'COLOR_PRINT'),
    ]);
    expect(await getCategoryDistribution(new Date('2026-04-25T08:00:00Z'))).toEqual([
      { category: '局部烫金（通版现货）', orderCount: 5 },
      { category: '彩印', orderCount: 3 },
      { category: '未分类', orderCount: 1 },
    ]);
  });

  it('一张工单多个款式时，同一产品线只计一次，不同产品线分别计入', async () => {
    dbMock.$queryRaw.mockResolvedValue([{ purpose: 'STANDARD', count: BigInt(2), items: [
      { pricingRoute: 'COLOR_PRINT', category: 'COLOR_PRINT' }, { pricingRoute: 'COLOR_PRINT', category: null }, { pricingRoute: 'STOCK_BLANK', category: null },
    ] }, line(1, 'COLOR_PRINT')]);
    expect(await getCategoryDistribution(new Date('2026-04-25T08:00:00Z'))).toEqual([
      { category: '彩印', orderCount: 3 },
      { category: '局部烫金（通版现货）', orderCount: 2 },
    ]);
  });

  it('工单数相同时按名称排列，与数据库返回顺序无关', async () => {
    const rows = [line(2, 'COLOR_PRINT'), line(2, 'CUSTOM_SINGLE_FLAT_FOIL'), line(2, 'MANUAL_QUOTE', null, 'SAMPLE_SHIPMENT')];
    dbMock.$queryRaw.mockResolvedValueOnce(rows).mockResolvedValueOnce([...rows].reverse());
    const now = new Date('2026-04-25T08:00:00Z');
    const first = await getCategoryDistribution(now);
    expect(first.map((row) => row.category).sort()).toEqual(['寄样品', '专版烫金', '彩印'].sort());
    expect(await getCategoryDistribution(now)).toEqual(first);
  });

  it('只统计当月提交且未取消的工单', async () => {
    dbMock.$queryRaw.mockResolvedValue([]);
    await getCategoryDistribution(new Date('2026-04-25T08:00:00Z'));
    const where = dbMock.$queryRaw.mock.calls[0]![1] as { sql: string; values: Date[] };
    expect(where.sql).toContain("o.status != 'CANCELLED'");
    expect(where.sql).toContain('o."submittedAt" >=');
    expect(where.values.map((value) => value.toISOString())).toEqual(['2026-03-31T16:00:00.000Z', '2026-04-30T16:00:00.000Z']);
  });
});

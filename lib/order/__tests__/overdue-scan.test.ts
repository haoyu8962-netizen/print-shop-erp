import { beforeEach, describe, expect, it, vi } from 'vitest';

const { dbMock } = vi.hoisted(() => ({
  dbMock: { order: { findMany: vi.fn() }, $transaction: vi.fn(), $queryRaw: vi.fn() },
}));

vi.mock('@/lib/db', () => ({ db: dbMock }));

import {
  ORDER_OVERDUE_NOTIFY_CAP,
  scanOverdueOrders,
} from '../overdue-scan';

// now = UTC 2026-07-07T04:00 = 上海 2026-07-07 12:00
const NOW = new Date('2026-07-07T04:00:00Z');

// promisedDate 存日历日的 UTC 零点（parseStrictYmd 口径）
const row = (id: string, ymd: string) => ({
  id,
  orderNo: `O-${id}`,
  customerRef: null,
  settlementType: 'EXTERNAL_SALES',
  submitter: { displayName: '外销甲' },
  sourceOrder: null,
  status: 'IN_PRODUCTION',
  promisedDate: new Date(`${ymd}T00:00:00Z`),
});

beforeEach(() => {
  dbMock.$transaction.mockImplementation(async (run) => run(dbMock));
  dbMock.$queryRaw.mockReset();
  dbMock.order.findMany.mockReset();
  dbMock.order.findMany.mockResolvedValue([]);
});

describe('scanOverdueOrders', () => {
  it('逾期条件在 SQL 层：未发货状态 + promisedDate < 今日上海日界 + NOT null', async () => {
    await scanOverdueOrders(NOW);
    const args = dbMock.order.findMany.mock.calls[0][0];
    expect(args.where.status).toEqual({
      in: [
        'DRAFT',
        'PENDING_FACTORY',
        'REJECTED',
        'CONFIRMED',
        'ON_HOLD',
        'RELEASED',
        'FOILING',
        'PACKING',
        'SUBMITTED',
        'SCHEDULING',
        'IN_PRODUCTION',
        'COMPLETED',
      ],
    });
    // 今日（上海 07-07）的日界 = UTC 07-06T16:00 —— 今天到期（due-soon）
    // 的行在 SQL 层就进不来，不需要再在 JS 里 filter。
    expect((args.where.promisedDate.lt as Date).toISOString()).toBe(
      '2026-07-06T16:00:00.000Z',
    );
    expect(args.where.NOT).toEqual({ promisedDate: null });
  });

  it('take = cap + 1（截断探针）；显式传 cap 时跟随', async () => {
    await scanOverdueOrders(NOW);
    expect(dbMock.order.findMany.mock.calls[0][0].take).toBe(
      ORDER_OVERDUE_NOTIFY_CAP + 1,
    );

    dbMock.order.findMany.mockClear();
    await scanOverdueOrders(NOW, 5);
    expect(dbMock.order.findMany.mock.calls[0][0].take).toBe(6);
  });

  it('按数据库选出的提醒次序返回结果，并报告尚未入选的数量', async () => {
    const data = Array.from({ length: 4 }, (_, i) => row(`o${i}`, '2026-07-05'));
    dbMock.$queryRaw.mockResolvedValue(['o3', 'o0', 'o1'].map(id => ({ id, total: BigInt(4) })));
    dbMock.order.findMany.mockResolvedValueOnce(data).mockResolvedValueOnce([data[0], data[1], data[3]]);
    const scan = await scanOverdueOrders(NOW, 3);
    expect(scan.rows.map(order => order.id)).toEqual(['o3', 'o0', 'o1']);
    expect(scan.truncated).toBe(true);
    expect(scan.remainingCount).toBe(1);
    expect(dbMock.order.findMany.mock.calls[1][0].where.id).toEqual({ in: ['o3', 'o0', 'o1'] });
  });

  it.each([0, -1, 201, 2.5])('拒绝无效的提醒数量 %i', async cap => {
    await expect(scanOverdueOrders(NOW, cap)).rejects.toThrow(RangeError);
    expect(dbMock.order.findMany).not.toHaveBeenCalled();
  });

  it('恰好 cap 行 → truncated=false', async () => {
    const cap = 3;
    dbMock.order.findMany.mockResolvedValue(
      Array.from({ length: cap }, (_, i) => row(`o${i}`, '2026-07-05')),
    );
    const r = await scanOverdueOrders(NOW, cap);
    expect(r.rows).toHaveLength(cap);
    expect(r.truncated).toBe(false);
    expect(r.remainingCount).toBe(0);
    expect(dbMock.$queryRaw).not.toHaveBeenCalled();
  });

  it('daysOverdue 是正整数，与 promisedDaysLeft 取反一致', async () => {
    dbMock.order.findMany.mockResolvedValue([
      row('a', '2026-07-05'),
      row('b', '2026-07-06'),
    ]);
    const r = await scanOverdueOrders(NOW);
    expect(r.rows.map((x) => x.daysOverdue)).toEqual([2, 1]);
    // -0 会让模板显示成「逾期 0 天」；SQL 边界排除了今天到期的行，
    // 这里锁死取反不会漏出 -0。
    expect(Object.is(r.rows[1].daysOverdue, 1)).toBe(true);
  });

  it('orderBy 逾期最久在前，orderNo 兜底保证截断稳定', async () => {
    await scanOverdueOrders(NOW);
    expect(dbMock.order.findMany.mock.calls[0][0].orderBy).toEqual([
      { promisedDate: 'asc' },
      { isUrgent: 'desc' },
      { orderNo: 'asc' },
    ]);
  });

  it('select 只取推送模板用得到的字段，不把整行工单搬进内存', async () => {
    await scanOverdueOrders(NOW);
    expect(dbMock.order.findMany.mock.calls[0][0].select).toEqual({
      id: true,
      orderNo: true,
      customerRef: true,
      settlementType: true,
      submitter: { select: { displayName: true } },
      sourceOrder: { select: { submitter: { select: { displayName: true } } } },
      status: true,
      promisedDate: true,
    });
  });

  it('每行带工单归属的外部销售：收费单取提交人，免费重做取原单销售', async () => {
    dbMock.order.findMany.mockResolvedValue([
      row('a', '2026-07-05'),
      {
        ...row('b', '2026-07-05'),
        settlementType: 'NO_CHARGE',
        submitter: { displayName: '管理员' },
        sourceOrder: { submitter: { displayName: '原单销售' } },
      },
    ]);
    const r = await scanOverdueOrders(NOW);
    expect(r.rows.map((x) => x.externalSalesName)).toEqual(['外销甲', '原单销售']);
  });
});

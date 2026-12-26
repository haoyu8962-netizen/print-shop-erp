import { describe, it, expect, vi, beforeEach } from 'vitest';
import { nextOrderNumber, OrderNumberError, type OrderSeqTxClient } from '../order-number';

function makeTx(existingOrderNos: string[] = []) {
  const queryRaw = vi.fn().mockResolvedValue(undefined);
  const numbers = new Map<string, number>();
  const findMany = vi.fn(async ({ where: { orderNo } }: { where: { orderNo: { startsWith: string } | { in: string[] } } }) =>
    existingOrderNos.filter(n => 'in' in orderNo ? orderNo.in.includes(n) : n.startsWith(orderNo.startsWith))
      .map(orderNo => ({ orderNo })));
  const sequence = {
    findUnique: vi.fn(async ({ where: { key } }: { where: { key: string } }) =>
      numbers.has(key) ? { value: numbers.get(key) } : null),
    upsert: vi.fn(async ({ create, update }: { create: { key: string; value: number }; update: { value: number } }) => {
      numbers.set(create.key, numbers.has(create.key) ? update.value : create.value);
    }),
  };
  const tx: OrderSeqTxClient & {
    _queryRaw: typeof queryRaw;
    _findMany: typeof findMany;
  } = {
    $executeRaw: queryRaw as unknown as OrderSeqTxClient['$executeRaw'],
    dailyDocumentSequence: sequence as unknown as OrderSeqTxClient['dailyDocumentSequence'],
    order: {
      findMany: findMany as unknown as OrderSeqTxClient['order']['findMany'],
    },
    _queryRaw: queryRaw,
    _findMany: findMany,
  };
  return tx;
}

// Anchored in the business timezone (+08:00) so calendar-day math is
// unambiguous across test envs.
const date = new Date('2026-04-23T09:00:00+08:00');

describe('nextOrderNumber', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('新的一天从 0001 开始，同日序号按文本排序保持数字顺序', async () => {
    const tx = makeTx([]);
    const numbers = [];
    for (let i = 0; i < 1_001; i++) numbers.push(await nextOrderNumber(tx, date));
    expect(numbers[0]).toBe('GD-260423-0001');
    expect(numbers[998]).toBe('GD-260423-0999');
    expect(numbers[999]).toBe('GD-260423-1000');
    expect(numbers).toEqual([...numbers].sort());
  });

  it('increments from the highest existing serial (not count)', async () => {
    // Hole in the middle — 003 was cancelled but still has the orderNo.
    // Count would be 4 → 005 collision; max → 006 (safe).
    const tx = makeTx([
      'GD-260423-001',
      'GD-260423-002',
      'GD-260423-004',
      'GD-260423-005',
    ]);
    expect(await nextOrderNumber(tx, date)).toBe('GD-260423-006');
  });

  it('zero-pads the serial to 3 digits', async () => {
    const tx = makeTx(['GD-260423-099']);
    expect(await nextOrderNumber(tx, date)).toBe('GD-260423-100');
  });

  it('does not mix historical YYYYMMDD-XXXX numbers into the new sequence', async () => {
    const tx = makeTx(['20260423-9999']);
    expect(await nextOrderNumber(tx, date)).toBe('GD-260423-0001');
  });

  it('acquires a per-day advisory lock before the lookup (concurrency guard)', async () => {
    const tx = makeTx([]);
    await nextOrderNumber(tx, date);

    expect(tx._queryRaw).toHaveBeenCalledOnce();
    const firstArg = tx._queryRaw.mock.calls[0][0] as TemplateStringsArray;
    expect(firstArg.join('?')).toMatch(/pg_advisory_xact_lock/);
    // The values baked into the tagged template should include the day
    // prefix so different days hash to different lock IDs.
    const values = tx._queryRaw.mock.calls[0].slice(1) as unknown[];
    expect(String(values[0])).toContain('20260423');
  });

  it('uses different lock keys on different days (no cross-day blocking)', async () => {
    const tx = makeTx([]);
    await nextOrderNumber(tx, new Date('2026-04-23T00:00:00+08:00'));
    await nextOrderNumber(tx, new Date('2026-04-24T00:00:00+08:00'));

    const key1 = (tx._queryRaw.mock.calls[0].slice(1) as unknown[])[0];
    const key2 = (tx._queryRaw.mock.calls[1].slice(1) as unknown[])[0];
    expect(String(key1)).toContain('20260423');
    expect(String(key2)).toContain('20260424');
    expect(key1).not.toBe(key2);
  });

  it('第 1000 张开始用四位序号，同一天只初始化一次', async () => {
    const tx = makeTx(['GD-260423-999']);
    expect(await nextOrderNumber(tx, date)).toBe('GD-260423-1000');
    expect(await nextOrderNumber(tx, date)).toBe('GD-260423-1001');
    expect(tx._findMany).toHaveBeenCalledOnce();
    expect(await nextOrderNumber(tx, new Date('2026-04-23T16:00:00Z'))).toBe('GD-260424-0001');
  });

  it('按已使用的最大数字续号', async () => {
    const tx = makeTx(['GD-260423-1000', 'GD-260423-999', 'GD-260423-2999']);
    expect(await nextOrderNumber(tx, date)).toBe('GD-260423-3000');
  });

  it('按当日既有格式继续三位或四位编号', async () => {
    for (const width of [3, 4]) {
      const existing = ['GD-260423-' + '99'.padStart(width, '0')];
      const tx = makeTx(existing);
      const next = await nextOrderNumber(tx, date);
      expect(next).toBe('GD-260423-' + '100'.padStart(width, '0'));
      existing.push(next);
      expect(await nextOrderNumber(tx, date)).toBe('GD-260423-' + '101'.padStart(width, '0'));
    }
  });

  it('兼容版本切换期间由旧进程增加的工单', async () => {
    const existing = ['GD-260423-996'];
    const tx = makeTx(existing);
    expect(await nextOrderNumber(tx, date)).toBe('GD-260423-997');
    existing.push('GD-260423-998', 'GD-260423-999');
    expect(await nextOrderNumber(tx, date)).toBe('GD-260423-1000');
    expect(await nextOrderNumber(tx, date)).toBe('GD-260423-1001');
  });

  it('最后一个编号只分配一次，超限后给出次日再开单的提示', async () => {
    const tx = makeTx(['GD-260423-9998']);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(await nextOrderNumber(tx, date)).toBe('GD-260423-9999');
    expect(warn).toHaveBeenCalledWith('[order:daily-number-capacity]', { businessDate: '20260423', value: 9999, capacity: 9999 });
    warn.mockRestore();
    await expect(nextOrderNumber(tx, date)).rejects.toThrow(/次日再开单/);
    expect(tx.dailyDocumentSequence.upsert).toHaveBeenCalledOnce();
  });

  it.each(['abc', '01', '000', '0000', '10000'])('拒绝异常历史序号 %s', async (serial) => {
    const tx = makeTx([`GD-260423-${serial}`]);
    await expect(nextOrderNumber(tx, date)).rejects.toThrow(OrderNumberError);
    expect(tx.dailyDocumentSequence.upsert).not.toHaveBeenCalled();
  });

  it('handles single-digit months/days with zero padding', async () => {
    const tx = makeTx([]);
    const jan5 = new Date('2026-01-05T10:00:00+08:00');
    expect(await nextOrderNumber(tx, jan5)).toBe('GD-260105-0001');
  });

  describe('business-timezone anchoring (Codex round 25 / P1)', () => {
    it('uses Asia/Shanghai calendar even when the Date points to a different UTC day', async () => {
      const tx = makeTx([]);
      // 2026-04-23 23:30 UTC = 2026-04-24 07:30 in Asia/Shanghai → day 24.
      const utcLateNight = new Date('2026-04-23T23:30:00Z');
      expect(await nextOrderNumber(tx, utcLateNight)).toBe('GD-260424-0001');
    });

    it('keeps same-business-day orders in the same prefix', async () => {
      const tx = makeTx([]);
      // 2026-04-23 00:30 CST (= 2026-04-22 16:30 UTC) → day 23.
      const earlyMorningCST = new Date('2026-04-22T16:30:00Z');
      // 2026-04-23 23:00 CST (= 2026-04-23 15:00 UTC) → day 23.
      const lateNightCST = new Date('2026-04-23T15:00:00Z');
      const first = await nextOrderNumber(tx, earlyMorningCST);
      const second = await nextOrderNumber(tx, lateNightCST);
      expect(first.startsWith('GD-260423-')).toBe(true);
      expect(second.startsWith('GD-260423-')).toBe(true);
    });
  });
});

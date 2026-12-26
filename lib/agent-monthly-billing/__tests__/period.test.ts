import { describe, expect, it } from 'vitest';
import {
  agentBillPeriodRange,
  assertClosedAgentBillPeriod,
  isAgentBillPeriod,
  isClosedAgentBillPeriod,
} from '../period';

describe('agent monthly bill Shanghai period', () => {
  it.each(['2026-01', '2026-12'])('accepts a strict month: %s', (period) => {
    expect(isAgentBillPeriod(period)).toBe(true);
  });

  it.each(['0000-01', '0026-02', '0099-12', '2026-00', '2026-13', '26-01', '2026-1'])('rejects %s', (period) => {
    expect(isAgentBillPeriod(period)).toBe(false);
    expect(() => agentBillPeriodRange(period)).toThrow('账期');
  });

  it('uses the exact Shanghai [start,end) instant range', () => {
    expect(agentBillPeriodRange('2026-05')).toEqual({
      start: new Date('2026-04-30T16:00:00.000Z'),
      end: new Date('2026-05-31T16:00:00.000Z'),
    });
  });

  it('按上海时间判断月份是否结束，格式错误不算已结束', () => {
    const lastMinute = new Date('2026-12-31T15:59:59.999Z');
    const nextMonth = new Date('2026-12-31T16:00:00.000Z');
    expect(isClosedAgentBillPeriod('2026-12', lastMinute)).toBe(false);
    expect(isClosedAgentBillPeriod('2026-12', nextMonth)).toBe(true);
    expect(isClosedAgentBillPeriod('2027-01', nextMonth)).toBe(false);
    expect(isClosedAgentBillPeriod('2026-13', nextMonth)).toBe(false);
  });

  it('allows only completed Shanghai months', () => {
    const now = new Date('2026-06-01T00:00:00.000Z');
    expect(() => assertClosedAgentBillPeriod('2026-05', now)).not.toThrow();
    expect(() => assertClosedAgentBillPeriod('2026-06', now)).toThrow(
      '只能生成已结束的上海日历月账单',
    );
  });
});

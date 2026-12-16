import { afterEach, describe, expect, it, vi } from 'vitest';
import { datedReportIdempotencyKey, reportIdempotencyKey } from '../report-idempotency';
const facts = { key: 'batch:0', kind: 'operation' as const, targetId: 'op-1', reporterId: 'worker-1', completedQty: 100, defectQty: 2, reworkQty: 1, workOrderProgressQuantity: 80 };
describe('refresh-stable report identity', () => {
  afterEach(() => { vi.useRealTimers(); });
  // 同一批次（刷新同一地址后重提）才复用标识；新进入页面的批次号由报工条数推导，见 report-batch。
  it('同一批次重提时标识不变，跨过上海午夜也不变', () => {
    vi.useFakeTimers();
    const keys = ['2026-09-21T00:00:00Z', '2026-09-21T15:59:59Z', '2026-09-21T16:00:01Z', '2026-09-23T00:00:00Z'].map(now => {
      vi.setSystemTime(new Date(now));
      return reportIdempotencyKey({ ...facts });
    });
    expect(new Set(keys).size).toBe(1);
    expect(keys[0]).toMatch(/^report:[0-9a-f]{64}$/);
  });
  it.each([{ key: 'batch:1' }, { completedQty: 101 }, { defectQty: 3 }, { reworkQty: 2 }, { workOrderProgressQuantity: 81 }, { reporterId: 'worker-2' }, { targetId: 'op-2' }, { kind: 'progress' as const }])('separates changed facts %j', change => {
    expect(reportIdempotencyKey({ ...facts, ...change })).not.toBe(reportIdempotencyKey(facts));
    expect(datedReportIdempotencyKey({ ...facts, ...change }, '2026-09-21')).not.toBe(datedReportIdempotencyKey(facts, '2026-09-21'));
  });
  it('旧版本标识的算法不变，才能认出升级前的报工', () => {
    expect(datedReportIdempotencyKey(facts, '2026-09-21')).toBe('report:645c9a8dcec288e91ea9c6358cf0baa6a0f76e59fd2f3be65e1047f9bd0345fd');
    expect(datedReportIdempotencyKey(facts, '2026-09-22')).not.toBe(datedReportIdempotencyKey(facts, '2026-09-21'));
  });
  it('retains old clients and rejects invalid explicit batch scopes', () => {
    expect(reportIdempotencyKey({ ...facts, key: 'legacy-request' })).toBe('legacy-request');
    expect(() => reportIdempotencyKey({ ...facts, key: 'batch:-1' })).toThrow();
  });
});

import Decimal from 'decimal.js';
import { describe, expect, it, vi } from 'vitest';

vi.mock('server-only', () => ({}));
vi.mock('@/lib/db', () => ({ db: {} }));
import { carriedProductionQuantity, productionQuantityDifferences } from '../quantity-differences';

type Style = { id: string; quantity: number };
function job(version: number, status: 'COMPLETED' | 'CARRIED' | 'PENDING', completed: string | null, items: Style[], snapshot: Record<string, unknown> = {}) {
  return { id: `job-${version}`, workOrderVersion: version, status, label: '局部烫金', workerName: '张师傅', completedQty: completed === null ? null : new Decimal(completed),
    snapshot: { lane: 'PARTIAL', fingerprint: 'same', itemFingerprints: Object.fromEntries(items.map(item => [item.id, `print-${item.id}`])), items: items.map(item => ({ ...item, name: `款${item.id}` })), ...snapshot } } as unknown as Parameters<typeof productionQuantityDifferences>[0][number];
}
const one = [{ id: 'a', quantity: 1000 }];
const two = [{ id: 'a', quantity: 1000 }, { id: 'b', quantity: 1000 }];
const summary = (jobs: Parameters<typeof productionQuantityDifferences>[0], version: number) =>
  productionQuantityDifferences(jobs, version).map(row => [row.itemName, row.ordered, row.produced, row.carried]);

describe('发货前核对产量', () => {
  it('本版登记的数量与订购量不同', () => {
    expect(summary([job(1, 'COMPLETED', '990', one)], 1)).toEqual([['款a', '1000', '990', '0']]);
    expect(summary([job(1, 'COMPLETED', '1000', one)], 1)).toEqual([]);
  });

  it('只改资料后沿用的数量继续参与核对', () => {
    const jobs = [job(1, 'COMPLETED', '990', one), job(2, 'CARRIED', null, one), job(3, 'CARRIED', null, one)];
    expect(summary(jobs, 2)).toEqual([['款a', '1000', '990', '990']]);
    expect(summary(jobs, 3)).toEqual([['款a', '1000', '990', '990']]);
  });

  it('改版增加数量后，旧版与本版产量合计', () => {
    const grown = [{ id: 'a', quantity: 1300 }];
    expect(summary([job(1, 'COMPLETED', '990', one), job(2, 'COMPLETED', '310', grown, { productionQuantities: { a: '310' } })], 2)).toEqual([]);
    expect(summary([job(1, 'COMPLETED', '990', one), job(2, 'COMPLETED', '300', grown, { productionQuantities: { a: '310' } })], 2)).toEqual([['款a', '1300', '1290', '990']]);
    expect(summary([job(1, 'COMPLETED', '990', one), job(2, 'PENDING', null, grown)], 2)).toEqual([]);
  });

  it('多款合计相同时仍逐款核对', () => {
    const completed = job(1, 'COMPLETED', '2000', two, { actualItemQuantities: { a: '990', b: '1010' } });
    expect(summary([completed], 1)).toEqual([['款a', '1000', '990', '0'], ['款b', '1000', '1010', '0']]);
    expect(summary([completed, job(2, 'CARRIED', null, two)], 2)).toEqual([['款a', '1000', '990', '990'], ['款b', '1000', '1010', '1010']]);
  });

  it('旧记录没有逐款数量时核对合计，不猜测是哪一款', () => {
    expect(summary([job(1, 'COMPLETED', '1990', two)], 1)).toEqual([[null, '2000', '1990', '0']]);
  });

  it('沿用任务显示旧版实际产量', () => {
    expect(carriedProductionQuantity({ actualCarriedQuantities: { a: '990', b: '1010' }, carriedQty: '0' })).toBe('2000');
    expect(carriedProductionQuantity({ carriedQty: '990' })).toBe('990');
    expect(carriedProductionQuantity(null)).toBe('0');
  });
});

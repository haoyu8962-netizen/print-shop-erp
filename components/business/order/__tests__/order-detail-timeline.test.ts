import { describe, expect, it } from 'vitest';
import { orderCancelImpact, reworkCancelImpactRows } from '../order-detail-timeline';

describe('orderCancelImpact', () => {
  it('lists already-loaded task and outsource counts', () => {
    expect(
      orderCancelImpact({
        pendingProductionCount: 2,
        inProgressProductionCount: 1,
        completedProductionCount: 3,
        liveOutsourceCount: 1,
      }),
    ).toEqual([
      { label: '取消未开工的生产工序', value: '2 个' },
      { label: '进行中工序需人工收尾', value: '1 个' },
      { label: '已报工工资保留', value: '3 个' },
      { label: '外协单需人工处理', value: '1 单已发出或进行中' },
    ]);
  });
});

// 业主 2026-12-04 规则 3：取消免费重做单的确认框只列真实影响。
describe('reworkCancelImpactRows', () => {
  const preview = { pendingJobs: 1, completedJobs: 2, pendingOperations: 3, retainedWages: 2, retainedReports: 4, tieredFoilReviewCount: 0 };
  it('lists settlement, closed work and retained wages', () => {
    expect(reworkCancelImpactRows(preview)).toEqual([
      { label: '重做单结算', value: '0.00 元（免费重做）' },
      { label: '取消未开工的生产任务', value: '1 个' },
      { label: '取消未结束的工序', value: '3 个' },
      { label: '已登记生产保留', value: '2 个任务，4 条报工' },
      { label: '已产生提成保留', value: '2 条，未结算的仍可在工单详情调整' },
    ]);
  });
  it('adds manual payroll review for tiered foil work', () => {
    expect(reworkCancelImpactRows({ ...preview, tieredFoilReviewCount: 2 }).at(-1)).toEqual({ label: '分档烫金工序转人工核定', value: '2 个' });
  });
});

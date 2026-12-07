// 管理员工单详情的取消影响摘要（旧的非管理员详情时间线已随客服角色删除）。

/** 业主 2026-12-04 规则 3：取消免费重做单的确认影响，数字全部来自服务端预览。 */
export function reworkCancelImpactRows(preview: {
  pendingJobs: number; completedJobs: number; pendingOperations: number;
  retainedWages: number; retainedReports: number; tieredFoilReviewCount: number;
}): Array<{ label: string; value: string }> {
  return [
    { label: '重做单结算', value: '0.00 元（免费重做）' },
    { label: '取消未开工的生产任务', value: `${preview.pendingJobs} 个` },
    { label: '取消未结束的工序', value: `${preview.pendingOperations} 个` },
    { label: '已登记生产保留', value: `${preview.completedJobs} 个任务，${preview.retainedReports} 条报工` },
    { label: '已产生提成保留', value: `${preview.retainedWages} 条，未结算的仍可在工单详情调整` },
    ...(preview.tieredFoilReviewCount > 0 ? [{ label: '分档烫金工序转人工核定', value: `${preview.tieredFoilReviewCount} 个` }] : []),
  ];
}

export function orderCancelImpact(input: {
  pendingProductionCount: number;
  inProgressProductionCount: number;
  completedProductionCount: number;
  liveOutsourceCount: number;
}): Array<{ label: string; value: string }> {
  return [
    {
      label: '取消未开工的生产工序',
      value: `${input.pendingProductionCount} 个`,
    },
    {
      label: '进行中工序需人工收尾',
      value: `${input.inProgressProductionCount} 个`,
    },
    {
      label: '已报工工资保留',
      value: `${input.completedProductionCount} 个`,
    },
    {
      label: '外协单需人工处理',
      value:
        input.liveOutsourceCount > 0
          ? `${input.liveOutsourceCount} 单已发出或进行中`
          : '无进行中外协',
    },
  ];
}

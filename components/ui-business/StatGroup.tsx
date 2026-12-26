import type { ComponentProps } from 'react';
import { cn } from '@/lib/utils';

// 一组 KPI 共用一张卡面：外框一层，格与格之间一条分隔线，不再一个数字一张卡。
// 组内的 StatCard（含外包一层 Link 的写法）自动去掉自己的边框、圆角和阴影。
//
// 分隔线用每格 1px ring + gap-px 叠成单线，外缘的 ring 由 overflow-hidden 裁掉，
// 因此列数随断点变化或末行不满时都不用逐格计算边框。列数由调用方用 className 传。
// 焦点框画在格子内侧，避免被 overflow-hidden 裁掉。
export function StatGroup({ className, ...props }: ComponentProps<'div'>) {
  const Comp = props['aria-label'] ? 'section' : 'div';
  return (
    <Comp
      data-slot="stat-group"
      className={cn(
        'grid min-w-0 gap-px overflow-hidden rounded-xl border bg-card shadow-sm',
        '[&_[data-slot=dashboard-kpi]]:rounded-none [&_[data-slot=dashboard-kpi]]:border-0 [&_[data-slot=dashboard-kpi]]:shadow-none [&_[data-slot=dashboard-kpi]]:ring-1 [&_[data-slot=dashboard-kpi]]:ring-border',
        '[&>a]:rounded-none [&>a]:focus-visible:-outline-offset-2',
        className,
      )}
      {...props}
    />
  );
}

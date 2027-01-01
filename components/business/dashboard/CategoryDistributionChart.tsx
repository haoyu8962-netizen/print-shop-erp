'use client';

import {
  Cell,
  Pie,
  PieChart,
  ResponsiveContainer,
  Tooltip,
} from 'recharts';
import {
  PRODUCT_CATEGORY_LABELS,
  productCategoryLabel,
} from '@/lib/auth/role-labels';
import type { ProductCategory } from '@/generated/prisma/enums';

// 本月产品线分布饼图。category 为产品线名称；传入 ProductCategory 枚举值
// 或 'UNCATEGORIZED' 时转成中文标签。

type CategoryDistributionChartProps = {
  data: ReadonlyArray<{ category: string; orderCount: number }>;
};

// 6 类常见 + "未分类" 兜底，固定颜色避免每次重渲染颜色重排（视觉
// 回归会因此 fail）。
const CATEGORY_COLOR_MAP: Record<string, string> = {
  BLANK_STOCK: 'var(--chart-1)',
  GENERIC_STOCK: 'var(--chart-2)',
  CUSTOM_FLAT_FOIL: 'var(--chart-3)',
  COLOR_PRINT: 'var(--chart-4)',
  STOCK_FOIL_ADD: 'var(--chart-5)',
  BYO_MATERIAL: 'var(--chart-6)',
  // 之前和 BYO_MATERIAL 同为 chart-6，饼图里两个扇区完全同色，只能
  // 靠图例文字区分。新增的 --chart-7 是 Okabe–Ito 里还没用掉的黄。
  UNCATEGORIZED: 'var(--chart-7)',
  // lib/order/product-line.ts 的产品线名称；与同义的产品分类同色。
  寄样品: 'var(--chart-1)',
  '局部烫金（通版现货）': 'var(--chart-2)',
  专版烫金: 'var(--chart-3)',
  彩印: 'var(--chart-4)',
  多种产品线: 'var(--chart-5)',
  未分类: 'var(--chart-7)',
};

function labelFor(category: string): string {
  if (category === 'UNCATEGORIZED') return '未分类';
  if (category in PRODUCT_CATEGORY_LABELS) {
    return productCategoryLabel(category as ProductCategory);
  }
  return category;
}

export function CategoryDistributionChart({
  data,
}: CategoryDistributionChartProps) {
  if (data.length === 0) {
    return (
      <div
        data-slot="dashboard-chart-category"
        className="flex h-80 w-full items-center justify-center text-sm text-muted-foreground"
      >
        暂无数据
      </div>
    );
  }
  const rows = data.map((d) => ({
    name: labelFor(d.category),
    value: d.orderCount,
    // 真正的「未知类目」用灰，不要再去撞已经分配出去的分类色。
    color: CATEGORY_COLOR_MAP[d.category] ?? 'var(--muted-foreground)',
  }));
  return (
    <div
      data-slot="dashboard-chart-category"
      className="min-w-0 w-full space-y-3"
    >
      <div className="h-64 min-w-0 w-full">
        <ResponsiveContainer
          width="100%"
          height="100%"
          initialDimension={{ width: 1, height: 1 }}
        >
          <PieChart>
            <Pie
              data={rows}
              dataKey="value"
              nameKey="name"
              cx="50%"
              cy="50%"
              outerRadius={84}
              innerRadius={48}
              paddingAngle={1}
              isAnimationActive={false}
              labelLine={false}
            >
              {rows.map((row) => (
                <Cell key={row.name} fill={row.color} />
              ))}
            </Pie>
            <Tooltip
              isAnimationActive={false}
              contentStyle={{
                fontSize: 12,
                backgroundColor: 'var(--popover)',
                borderColor: 'var(--border)',
                color: 'var(--popover-foreground)',
              }}
              formatter={(value, name) => [
                `${Number(value)} 单`,
                String(name ?? ''),
              ]}
            />
          </PieChart>
        </ResponsiveContainer>
      </div>
      {/* HTML labels wrap independently of the SVG viewport; every category
          and count stays readable without hovering a pie segment. */}
      <ul aria-label="产品类目与工单数量" className="space-y-2 text-sm">
        {rows.map((row) => (
          <li
            key={row.name}
            className="grid min-w-0 grid-cols-[auto_minmax(0,1fr)_auto] items-start gap-2"
          >
            <span
              aria-hidden="true"
              className="mt-1.5 size-2 shrink-0 rounded-full"
              style={{ backgroundColor: row.color }}
            />
            <span className="admin-wrap-anywhere min-w-0">{row.name}</span>
            <span className="shrink-0 whitespace-nowrap font-sans tabular-nums">
              {row.value} 单
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}

import type Decimal from 'decimal.js';
import { formatMoney } from '@/lib/dashboard/format';

type PayslipRow = { label: string; value: string };

/** 师傅端工资单：各项明细逐行列出，最后一行是本单金额。 */
export function WorkerPayslip({ rows, totalLabel, total }: {
  rows: readonly PayslipRow[];
  totalLabel: string;
  total: Decimal.Value;
}) {
  return (
    <dl className="divide-y rounded-xl border bg-card px-4 text-sm">
      {rows.map((row) => (
        <div key={row.label} className="flex items-baseline justify-between gap-4 py-3">
          <dt className="text-muted-foreground">{row.label}</dt>
          <dd className="worker-wrap-anywhere min-w-0 text-right tabular-nums">{row.value}</dd>
        </div>
      ))}
      <div className="flex items-baseline justify-between gap-4 py-3">
        <dt className="font-medium">{totalLabel}</dt>
        <dd className="worker-wrap-anywhere min-w-0 text-right text-xl font-semibold tabular-nums">{formatMoney(total)}</dd>
      </div>
    </dl>
  );
}

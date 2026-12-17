import { formatMoney } from '@/lib/dashboard/format';
import type { OrderAmountPresentation } from '@/lib/order/amount-presentation';
import type { SalesOrderFeeLine, SalesOrderFees } from '@/lib/order/sales-order-fees';
import { cn } from '@/lib/utils';

/** 销售详情与列表预览共用的费用分项；取消结算后的原报价单独列出，不与应付合计相加。 */
export function SalesOrderFeeBreakdown({
  fees,
  total,
}: {
  fees: Pick<SalesOrderFees, 'feeLines' | 'originalFee'>;
  total: OrderAmountPresentation;
}) {
  const hasPendingAmount = fees.feeLines.some((line) => line.amount === null);
  return (
    <div className="space-y-3">
      {fees.feeLines.length > 0 ? (
        <FeeLines lines={fees.feeLines} />
      ) : (
        <p className="text-sm text-muted-foreground">暂无费用分项</p>
      )}
      <div className="flex items-baseline justify-between gap-3 border-t-2 border-foreground pt-3">
        <span className="text-sm font-medium">
          {!total.pending && hasPendingAmount ? '已知合计（不含待定）' : '合计'}
        </span>
        <strong className={cn('font-sans text-xl tabular-nums', total.pending && 'text-sm text-primary')}>
          {total.label}
          {total.estimated ? <EstimatedMark /> : null}
        </strong>
      </div>
      {fees.originalFee ? (
        <section aria-label="取消前报价" className="rounded-lg bg-muted/50 px-3 py-2 text-sm">
          <div className="flex items-baseline justify-between gap-3 py-1">
            <h3 className="font-medium">取消前报价</h3>
            <span className="shrink-0 font-sans tabular-nums">{formatMoney(fees.originalFee.amount)}</span>
          </div>
          <p className="text-xs text-muted-foreground">历史金额，不计入应付。</p>
          <FeeLines lines={fees.originalFee.lines} />
        </section>
      ) : null}
    </div>
  );
}

function FeeLines({ lines }: { lines: readonly SalesOrderFeeLine[] }) {
  return (
    <dl className="divide-y text-sm">
      {lines.map((line) => (
        <div key={line.id} className="flex min-w-0 justify-between gap-3 py-2">
          <dt className="admin-wrap-anywhere min-w-0 text-muted-foreground">{line.label}</dt>
          <dd className="shrink-0 font-sans font-medium tabular-nums">
            {line.amount === null ? '待定' : formatMoney(line.amount)}
            {line.estimated ? <EstimatedMark /> : null}
          </dd>
        </div>
      ))}
    </dl>
  );
}

function EstimatedMark() {
  return <span className="ml-1 text-xs font-normal text-muted-foreground">估</span>;
}

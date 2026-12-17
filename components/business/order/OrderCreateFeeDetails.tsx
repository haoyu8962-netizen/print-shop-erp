import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { formatMoney } from '@/lib/dashboard/format';
import { cn } from '@/lib/utils';
import type { LatestOrderFees } from '@/lib/order/create-order-quote-presentation';
import type {
  OrderFormBRailProps,
  OrderFormBQuoteStatus,
} from './order-create-fee-types';
import { ORDER_FORM_QUOTE_STATUS_LABELS } from './order-create-fee-summary';

function FeeRow({
  label: name,
  amount: total,
  knownAmount,
  status: totalStatus = 'complete',
  source,
  detail = false,
}: {
  label: string;
  amount: string | null;
  /** 只有一部分已核出时的金额，其余仍待核。 */
  knownAmount?: string | null;
  status?: OrderFormBQuoteStatus;
  source?: 'AUTO' | 'ADMIN' | 'MIXED';
  detail?: boolean;
}) {
  const partlyKnown = totalStatus !== 'complete' && knownAmount != null;
  const label = partlyKnown ? `${name}（另有待核金额）` : name;
  const amount = partlyKnown ? knownAmount : total;
  const status = partlyKnown ? 'complete' : totalStatus;
  return (
    <div
      className={cn(
        'flex flex-wrap items-start justify-between gap-3 py-2',
        detail && 'pl-3 text-xs',
      )}
    >
      <dt className="min-w-0 break-words text-muted-foreground">{label}</dt>
      <dd className="flex shrink-0 flex-wrap items-center justify-end gap-1.5 text-right tabular-nums">
        {status === 'complete' && amount !== null ? (
          <>
            <span className={cn(!detail && 'font-semibold')}>
              {formatMoney(amount)}
            </span>
            {source ? (
              <Badge variant="outline">
                {source === 'ADMIN'
                  ? '人工价'
                  : source === 'MIXED'
                    ? '含人工价'
                    : '估'}
              </Badge>
            ) : null}
          </>
        ) : (
          <span
            className={cn(
              status === 'error' ? 'text-destructive' : 'text-muted-foreground',
            )}
          >
            {ORDER_FORM_QUOTE_STATUS_LABELS[status]}
          </span>
        )}
      </dd>
    </div>
  );
}

export function OrderCreateFeeDetails({
  quoteItems,
  packaging,
  plateFee,
  logistics,
  otherCharges,
  onItemClick,
}: Pick<
  OrderFormBRailProps,
  | 'quoteItems'
  | 'packaging'
  | 'plateFee'
  | 'logistics'
  | 'usesExternalSalesPricing'
  | 'onItemClick'
> & { otherCharges?: LatestOrderFees['otherCharges'] }) {
  return (
    <div className="divide-y text-sm">
      {feeDesignGroups(quoteItems).map((group) => <section key={group.key}>
        {group.label ? <h3 className="pt-3 font-semibold">{group.label}</h3> : null}
        {group.items.map((item) => <div key={item.key}>
          {onItemClick && item.design ? <Button type="button" variant="ghost"
            className="mt-1 h-auto min-h-11 w-full justify-start whitespace-normal text-left"
            onClick={() => onItemClick(item.key)} aria-label={`编辑${group.label} · ${item.specificationLabel}`}>
            {item.specificationLabel}
          </Button> : item.specificationLabel ? <p className="pt-2 text-xs">{item.specificationLabel}</p> : null}
          <dl>
            <FeeRow label={item.label} status={item.status} amount={item.amount} source={item.pricingSource ?? 'AUTO'} />
            {item.status === 'complete' && item.pricingSource !== 'ADMIN' ? item.components.map((line, i) => (
              <FeeRow key={`${line.label}-${i}`} label={line.label} amount={line.amount} detail />
            )) : null}
          </dl>
        </div>)}
      </section>)}
      <dl className="divide-y">
        <FeeRow
          label={packaging.label ?? '包装费'}
          amount={packaging.amount}
          knownAmount={packaging.knownAmount}
          status={packaging.status}
          source={packaging.pricingSource ?? 'AUTO'}
        />
        {plateFee ? (
          <FeeRow label={plateFee.label} amount={null} status="incomplete" />
        ) : null}
            <FeeRow
              label={logistics?.packagingLabel ?? '纸箱耗材'}
              amount={logistics?.packagingAmount ?? null}
              status={
                logistics?.packagingAmount != null
                  ? 'complete'
                  : (logistics?.status ?? 'missing')
              }
              source="AUTO"
            />
            <FeeRow
              label={logistics?.shippingLabel ?? '快递费'}
              amount={logistics?.shippingAmount ?? null}
              knownAmount={logistics?.knownShippingAmount}
              status={
                logistics?.shippingAmount != null
                  ? 'complete'
                  : (logistics?.status ?? 'missing')
              }
              source="AUTO"
            />
            {logistics?.addresses?.map(({ key, ...address }) => (
              <FeeRow key={key} {...address} detail />
            ))}
        {otherCharges ? (
          <FeeRow label="整单费用与减免" amount={otherCharges.amount}
            knownAmount={otherCharges.amount} status={otherCharges.pending ? 'incomplete' : 'complete'} source="ADMIN" />
        ) : null}
      </dl>
    </div>
  );
}

function feeDesignGroups(items: OrderFormBRailProps['quoteItems']) {
  const groups = new Map<string, { key: string; label?: string; items: OrderFormBRailProps['quoteItems'][number][] }>();
  for (const item of items) {
    const key = item.design?.key ?? item.key;
    const group = groups.get(key) ?? { key, label: item.design?.label, items: [] };
    group.items.push(item);
    groups.set(key, group);
  }
  return [...groups.values()];
}

'use client';

import { MetaList } from '@/components/ui-business';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { formatMoney } from '@/lib/dashboard/format';
import { formatUnitPrice } from '@/lib/format/unit-price';
import type { OrderChangePendingItemPrice } from '@/lib/order/change-request-item-prices';
import { externalPriceBusinessText } from '@/lib/price/external-price-display';

export type ItemPriceDraft = { unitPrice: string; fixedFee: string; reason: string };
export type OrderChangeItemPriceDrafts = Record<string, ItemPriceDraft>;
type ItemPriceResolution = ItemPriceDraft & { itemId: string; expectedQuantity: number };

const EMPTY_DRAFT: ItemPriceDraft = { unitPrice: '', fixedFee: '', reason: '' };
const UNIT_PRICE_PATTERN = /^\d{1,6}(?:\.\d{1,4})?$/u;
const MONEY_PATTERN = /^\d{1,10}(?:\.\d{1,2})?$/u;

/** 已填写过的款式沿用输入内容，其余从预览结果带入。 */
export function mergeItemPriceDrafts(items: readonly OrderChangePendingItemPrice[], current: OrderChangeItemPriceDrafts = {}): OrderChangeItemPriceDrafts {
  return Object.fromEntries(items.map((item) => [item.itemId, current[item.itemId] ?? {
    unitPrice: item.unitPrice ?? '', fixedFee: item.fixedFee ?? '', reason: item.reason ?? '',
  }]));
}

export function changeItemPriceDraft(drafts: OrderChangeItemPriceDrafts, itemId: string, field: keyof ItemPriceDraft, value: string): OrderChangeItemPriceDrafts {
  return { ...drafts, [itemId]: { ...(drafts[itemId] ?? EMPTY_DRAFT), [field]: value } };
}

export function buildItemPriceResolutions(items: readonly OrderChangePendingItemPrice[], drafts: OrderChangeItemPriceDrafts): {
  resolutions: ItemPriceResolution[];
  missing: string[];
} {
  const resolutions: ItemPriceResolution[] = [];
  const missing: string[] = [];
  for (const item of items) {
    const draft = drafts[item.itemId] ?? EMPTY_DRAFT;
    const [unitPrice, fixedFee, reason] = [draft.unitPrice.trim(), draft.fixedFee.trim(), draft.reason.trim()];
    const invalid = [
      ...(UNIT_PRICE_PATTERN.test(unitPrice) ? [] : ['单价']),
      ...(MONEY_PATTERN.test(fixedFee) ? [] : ['固定费用']),
      ...(reason ? [] : ['依据']),
    ].map((field) => `${externalPriceBusinessText(item.label)}${field}`);
    missing.push(...invalid);
    if (invalid.length === 0) resolutions.push({ itemId: item.itemId, expectedQuantity: item.quantity, unitPrice, fixedFee, reason });
  }
  return { resolutions, missing };
}

export function OrderChangeItemPriceEditor({ items, drafts, disabled, onChange }: {
  items: readonly OrderChangePendingItemPrice[];
  drafts: OrderChangeItemPriceDrafts;
  disabled: boolean;
  onChange: (itemId: string, field: keyof ItemPriceDraft, value: string) => void;
}) {
  if (items.length === 0) return null;
  return (
    <fieldset disabled={disabled} className="space-y-3">
      <legend className="text-sm font-semibold">改尺寸款单价</legend>
      <p className="text-xs text-muted-foreground">改尺寸款没有自动报价，内容变化后须重新填写。没有固定费用时填 0。</p>
      {items.map((item) => {
        const draft = drafts[item.itemId] ?? EMPTY_DRAFT;
        const label = externalPriceBusinessText(item.label);
        const input = (field: 'unitPrice' | 'fixedFee', name: string, placeholder: string) => (
          <label className="space-y-1 text-xs">
            <span>{name}（元）</span>
            <Input aria-label={`${label}${name}`} inputMode="decimal" maxLength={13} placeholder={placeholder}
              value={draft[field]} onChange={(event) => onChange(item.itemId, field, event.target.value)} />
          </label>
        );
        return (
          <div key={item.itemId} className="space-y-2 border-t pt-3 first-of-type:border-t-0 first-of-type:pt-0">
            <div>
              <p className="admin-wrap-anywhere text-sm font-medium">
                <MetaList>
                  {label}
                  {item.previousQuantity === item.quantity
                    ? `${item.quantity.toLocaleString('zh-CN')} 个`
                    : `${item.previousQuantity.toLocaleString('zh-CN')} → ${item.quantity.toLocaleString('zh-CN')} 个`}
                </MetaList>
              </p>
              <p className="admin-wrap-anywhere mt-0.5 text-xs">
                原单价 {formatUnitPrice(item.previousUnitPrice)}，固定费用 {formatMoney(item.previousFixedFee)}，小计 {formatMoney(item.previousSubtotal)}
                {item.previousReason ? `（${item.previousReason}）` : ''}。
              </p>
            </div>
            <div className="grid gap-2 sm:grid-cols-[minmax(7rem,0.5fr)_minmax(7rem,0.5fr)_minmax(12rem,1.35fr)]">
              {input('unitPrice', '单价', '0.0000')}
              {input('fixedFee', '固定费用', '0.00')}
              <label className="space-y-1 text-xs">
                <span>单价依据</span>
                <Textarea aria-label={`${label}依据`} rows={2} maxLength={500} placeholder="例如：与客户确认的新单价"
                  value={draft.reason} onChange={(event) => onChange(item.itemId, 'reason', event.target.value)} />
              </label>
            </div>
          </div>
        );
      })}
    </fieldset>
  );
}

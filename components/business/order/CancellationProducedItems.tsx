import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import type { AdminOrderWorkspaceRow } from '@/lib/order/admin-workspace';
import type { CancellationSettlementPreview } from '@/lib/order/change-request';
import { orderItemRowLabel } from '@/lib/order/item-label';
import type { ProducedItemDraft } from './admin-order-cancellation-review';

/** 多款工单取消时核对各款已产数量：默认按合计推算，也可以按清点结果逐款填写。 */
export function CancellationProducedItems({ items, draft, preview, disabled, onChange }: {
  items: AdminOrderWorkspaceRow['items'];
  draft: ProducedItemDraft;
  preview: CancellationSettlementPreview | null;
  disabled: boolean;
  onChange: (draft: ProducedItemDraft) => void;
}) {
  const estimated = preview?.allocationBasis === 'ESTIMATED' ? preview.allocation : null;
  const quantityOf = (id: string) => estimated?.find((row) => row.orderItemId === id)?.producedQty;
  return (
    <div data-slot="cancellation-produced-items" className="space-y-2 text-xs">
      {!draft && estimated ? (
        <p>
          各款已产数量没有全部登记，本次按计划数量推算：
          {items.map((item) => `${orderItemRowLabel(item)} ${quantityOf(item.id) ?? 0} 个`).join('，')}。与实际不符时请逐款填写。
        </p>
      ) : null}
      <Button
        type="button"
        size="sm"
        variant="outline"
        disabled={disabled}
        aria-expanded={draft !== null}
        onClick={() => onChange(draft ? null : Object.fromEntries(items.map((item) => [item.id, String(quantityOf(item.id) ?? '')])))}
      >
        {draft ? '改按合计推算各款数量' : '逐款填写已产数量'}
      </Button>
      {draft ? (
        <fieldset disabled={disabled} className="min-w-0 space-y-2">
          <legend className="font-medium">逐款已产数量</legend>
          {items.map((item) => (
            <label key={item.id} className="block space-y-1">
              <span className="admin-wrap-anywhere">{orderItemRowLabel(item)}（计划 {item.quantity} 个）</span>
              <Input
                type="number"
                min={0}
                max={item.quantity}
                step={1}
                value={draft[item.id] ?? ''}
                onChange={(event) => onChange({ ...draft, [item.id]: event.target.value })}
              />
            </label>
          ))}
        </fieldset>
      ) : null}
    </div>
  );
}

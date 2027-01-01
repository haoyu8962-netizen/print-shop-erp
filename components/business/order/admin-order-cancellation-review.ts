import Decimal from 'decimal.js';
import type { AdminOrderWorkspaceRow } from '@/lib/order/admin-workspace';
import type { CancellationSettlementPreview, CancellationSettlementReference } from '@/lib/order/change-request';
import { orderItemRowLabel } from '@/lib/order/item-label';

/** 参考价不能直接采用、必须由管理员核定金额并填写依据的原因；能直接采用时为 null。 */
export function manualSettlementCause(preview: CancellationSettlementReference): string | null {
  if (preview.calculation === 'PROOF_PARTIAL_MANUAL_V1') return '打样只完成部分数量';
  if (preview.calculation === 'MIXED_PACKAGING_MANUAL_V1') return '混装各款已产数量不能换算包装数量';
  if (preview.calculation === 'REDUCTION_EXCEEDS_MANUAL_V1') return '减免大于已产费用';
  return null;
}

/** 需要人工核定时金额留空，避免直接采用不完整的参考价。 */
export function initialSettlementFee(preview: CancellationSettlementReference): string {
  return manualSettlementCause(preview) ? '' : preview.referenceSettleFee;
}

/** 逐款填写的已产数量，键为款式编号；没有逐款填写时为 null，由系统按合计推算。 */
export type ProducedItemDraft = Record<string, string> | null;

type ReviewItem = Pick<AdminOrderWorkspaceRow['items'][number], 'id' | 'sequence' | 'fig' | 'name' | 'specification' | 'quantity'>;

/** 逐款数量都有效且合计一致时返回提交内容，否则返回要补正的问题。 */
export function reviewProducedItems(
  items: readonly ReviewItem[],
  draft: NonNullable<ProducedItemDraft>,
  producedQuantity: number,
): { issue: string } | { issue: null; producedItems: Array<{ orderItemId: string; producedQty: number }> } {
  const producedItems: Array<{ orderItemId: string; producedQty: number }> = [];
  for (const item of items) {
    const text = draft[item.id]?.trim() ?? '';
    const producedQty = /^\d+$/u.test(text) ? Number(text) : Number.NaN;
    if (!Number.isSafeInteger(producedQty) || producedQty > item.quantity) {
      return { issue: `请填写 ${orderItemRowLabel(item)} 的已产数量，0–${item.quantity} 之间的整数。` };
    }
    producedItems.push({ orderItemId: item.id, producedQty });
  }
  const total = producedItems.reduce((sum, item) => sum + item.producedQty, 0);
  return total === producedQuantity ? { issue: null, producedItems }
    : { issue: `逐款合计 ${total} 个，须与已产数量 ${producedQuantity} 个一致。` };
}

export function cancellationReviewIssue({
  producedQuantity,
  totalQuantity,
  itemsIssue = null,
  note = '',
  preview,
  previewQuantity,
  finalFee,
  adjustmentReason,
}: {
  producedQuantity: number | null;
  totalQuantity: number;
  /** 逐款填写的已产数量还需补正的问题。 */
  itemsIssue?: string | null;
  note?: string;
  preview: (CancellationSettlementReference & Partial<Pick<CancellationSettlementPreview, 'allocationBasis'>>) | null;
  previewQuantity: number | null;
  finalFee: string;
  adjustmentReason: string;
}): string | null {
  if (producedQuantity === null || !Number.isSafeInteger(producedQuantity) || producedQuantity < 0 || producedQuantity > totalQuantity) {
    return `请填写 0–${totalQuantity} 之间的已产数量。`;
  }
  if (itemsIssue) return itemsIssue;
  if (!preview || previewQuantity !== producedQuantity) {
    return '请先按当前已产数量计算参考价，再核对最终结算金额。';
  }
  const amount = finalFee.trim();
  const manualCause = manualSettlementCause(preview);
  if (!/^\d{1,10}(?:\.\d{1,2})?$/u.test(amount)) {
    return manualCause
      ? `${manualCause}，请核定最终结算金额，最多两位小数。`
      : '请填写最终结算金额，最多两位小数。';
  }
  if (manualCause && !adjustmentReason.trim()) {
    return `${manualCause}，请填写最终结算金额的核定依据。`;
  }
  if (!new Decimal(amount).eq(preview.referenceSettleFee) && !adjustmentReason.trim()) {
    return '最终金额与参考价不同，请填写结算调整原因。';
  }
  if (preview.allocationBasis === 'COUNTED' && !note.trim()) {
    return '已逐款填写已产数量，请在裁决说明中写明清点依据。';
  }
  return null;
}

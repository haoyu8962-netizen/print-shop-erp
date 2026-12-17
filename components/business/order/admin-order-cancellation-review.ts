import Decimal from 'decimal.js';
import type { CancellationSettlementReference } from '@/lib/order/change-request';

/** 参考价不能直接采用、必须由管理员核定金额并填写依据的原因；能直接采用时为 null。 */
export function manualSettlementCause(preview: CancellationSettlementReference): string | null {
  if (preview.calculation === 'PROOF_PARTIAL_MANUAL_V1') return '打样只完成部分数量';
  if (preview.calculation === 'MIXED_PACKAGING_MANUAL_V1') return '混装各款已产数量不能换算包装数量';
  return null;
}

/** 需要人工核定时金额留空，避免直接采用不完整的参考价。 */
export function initialSettlementFee(preview: CancellationSettlementReference): string {
  return manualSettlementCause(preview) ? '' : preview.referenceSettleFee;
}

export function cancellationReviewIssue({
  producedQuantity,
  totalQuantity,
  preview,
  previewQuantity,
  finalFee,
  adjustmentReason,
}: {
  producedQuantity: number | null;
  totalQuantity: number;
  preview: CancellationSettlementReference | null;
  previewQuantity: number | null;
  finalFee: string;
  adjustmentReason: string;
}): string | null {
  if (producedQuantity === null || !Number.isSafeInteger(producedQuantity) || producedQuantity < 0 || producedQuantity > totalQuantity) {
    return `请填写 0–${totalQuantity} 之间的已产数量。`;
  }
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
  return null;
}

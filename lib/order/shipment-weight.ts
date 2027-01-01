/**
 * 最后一个地址确认发货时，寄付且计物流费的工单必须每个地址都有承运商最终计费重量，
 * 包括此前已发货的地址。顺丰到付、打样和免费工单不需要。详情页提示与发货校验共用。
 */
export function shipmentsMissingBillableWeight<T extends { weightKg: unknown }>(
  order: { billsLogistics: boolean; isSfCollect: boolean },
  shipments: readonly T[],
): T[] {
  return order.billsLogistics && !order.isSfCollect ? shipments.filter((shipment) => !shipment.weightKg) : [];
}

/** 「地址 1、3」 */
export function shipmentSequencesLabel(sequences: readonly number[]): string {
  return `地址 ${[...sequences].sort((left, right) => left - right).join('、')}`;
}

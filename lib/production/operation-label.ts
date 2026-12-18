const OPERATION_LABELS: Record<string, string> = { PARTIAL: '局部烫金', FULL: '专版烫金', PACKING: '打包入袋' };

/** 计件工序名称；包装按计件单位区分入袋与装盒。 */
export function operationLabel(operationType: string, unit?: string): string {
  if (unit === 'PER_BOX') return '打包装盒';
  return OPERATION_LABELS[operationType] ?? '工序资料缺失';
}

export type OperationQuantityUnit = '个' | '袋' | '盒';

/** 师傅填报的合格数单位。烫金无论按次还是按个计价，都填报个数。 */
export function operationQuantityUnit(unit: string): OperationQuantityUnit {
  if (unit === 'PER_BOX') return '盒';
  return unit === 'PER_BAG' ? '袋' : '个';
}

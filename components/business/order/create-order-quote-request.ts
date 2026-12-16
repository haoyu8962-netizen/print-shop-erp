export type CreateOrderQuoteRequestGate = {
  sequence: number;
  latestRequestId: number;
};

export function createOrderQuoteRequestGate(): CreateOrderQuoteRequestGate {
  return { sequence: 0, latestRequestId: 0 };
}

export function beginOrderQuoteRequest(
  gate: CreateOrderQuoteRequestGate,
): number {
  const requestId = ++gate.sequence;
  gate.latestRequestId = requestId;
  return requestId;
}

export function invalidateOrderQuoteRequests(
  gate: CreateOrderQuoteRequestGate,
): void {
  gate.latestRequestId = ++gate.sequence;
}

/** 响应不再适用时清除它自己的等待记录，使相同内容可以重新报价；较新的请求和已返回的结果保留。 */
export function releasePendingOrderQuote<T extends { pendingRequestId?: number }>(
  current: T | null,
  requestId: number,
): T | null {
  return current?.pendingRequestId === requestId ? null : current;
}

export function isCurrentOrderQuoteResponse(args: {
  gate: CreateOrderQuoteRequestGate;
  requestId: number;
  inputKey: string;
  currentInputKey: string;
  fieldIds: readonly string[];
  currentFieldIds: readonly string[];
}): boolean {
  return (
    args.gate.latestRequestId === args.requestId &&
    args.inputKey === args.currentInputKey &&
    args.fieldIds.length === args.currentFieldIds.length &&
    args.fieldIds.every(
      (fieldId, index) => fieldId === args.currentFieldIds[index],
    )
  );
}

export type OrderCostMutationResult =
  | { status: 'success'; costEntryId: string }
  | { status: 'invalid'; fieldErrors: Record<string, string[]> }
  | { status: 'error'; message: string };

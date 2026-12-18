import { listProductionQuantityDifferences } from '@/lib/production/quantity-differences';

/** Internal delivery check; never changes the customer's ordered/shipment quantity. */
export async function ProductionDeliverySummary({ orderId, version }: { orderId: string; version: number }) {
  const differences = await listProductionQuantityDifferences(orderId, version);
  if (!differences.length) return null;
  return <aside className="space-y-2 rounded-lg border p-3" aria-label="生产数量差异"><h3 className="font-medium">发货前核对数量</h3>{differences.map(row => <p key={row.key} className="admin-wrap-anywhere text-sm">{row.label} · {row.itemName ?? '各款合计'} · {row.workerName}：订购 {row.ordered} 个，实际完成 {row.produced} 个{row.carried === '0' ? '' : `（含改版前 ${row.carried} 个）`}。请核对本票交付数量。</p>)}</aside>;
}

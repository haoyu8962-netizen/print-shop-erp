import { orderItemFigure, type OrderItemFigureSource } from '@/lib/order/item-figure';

type StyleSnapshot = {
  lane?: string;
  items?: Array<{ id: string; name: string; quantity: number; frontFoilColors?: string[]; backFoilColors?: string[] }>;
  productionQuantities?: Record<string, string>;
};

/** 一项生产任务的款式说明，供同工序同件数的任务相互区分。图号取工单当前款式，已移除的款式只显示款名。 */
export function productionTaskStyles(snapshot: unknown, orderItems: ReadonlyArray<OrderItemFigureSource & { id: string }>): Array<{ id: string; text: string }> {
  const { lane, items = [], productionQuantities } = (snapshot ?? {}) as StyleSnapshot;
  return items.map(item => {
    const orderItem = orderItems.find(row => row.id === item.id);
    const planned = productionQuantities?.[item.id] ?? String(item.quantity);
    const passCount = lane === 'PARTIAL' ? (item.frontFoilColors?.length ?? 0) + (item.backFoilColors?.length ?? 0) : 0;
    return { id: item.id, text: [
      ...(orderItem ? [`图 ${orderItemFigure(orderItem)}`] : []),
      item.name,
      planned === '0' ? '本次无需生产' : `计划 ${planned} 个`,
      ...(passCount ? [`过版 ${passCount} 次`] : []),
    ].join(' · ') };
  });
}

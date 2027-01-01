export type OrderItemFigureSource = { fig: number | null; sequence: number };

/**
 * 给人看的图号、款号，与打印单一致。sequence 只用于排序和内部键：
 * 建单时删过款式的工单，两者会不同；没有图号的工单（如重做单）按 sequence 显示。
 */
export function orderItemFigure(item: OrderItemFigureSource): number {
  return item.fig ?? item.sequence;
}

/** 修改申请快照中的款号；快照是 JSON，没有可用编号时为 null。 */
export function snapshotItemFigure(item: Record<string, unknown>): number | null {
  const sequence = finiteNumber(item.sequence);
  const fig = finiteNumber(item.fig);
  return sequence === null ? fig : orderItemFigure({ fig, sequence });
}

function finiteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

type NamedItemFigureSource = OrderItemFigureSource & { id: string; name: string };

/** 各款在提示中的款号，按款式 id 取用；历史工单的款号重复时加款名区分。只用于显示，不写入报价资料。 */
export function orderItemFigureLabels(items: readonly NamedItemFigureSource[]): ReadonlyMap<string, string> {
  const figures = items.map(orderItemFigure);
  return new Map(items.map((item, index) => {
    const figure = figures[index]!;
    const repeated = figures.filter((other) => other === figure).length > 1;
    return [item.id, repeated ? `${figure}（${item.name}）` : String(figure)];
  }));
}

/** 修改申请快照中各款的款号，规则同上；没有可用编号时显示“—”。 */
export function snapshotItemFigureLabels(items: readonly Record<string, unknown>[]): ReadonlyMap<unknown, string> {
  const figures = items.map(snapshotItemFigure);
  return new Map(items.map((item, index) => {
    const figure = figures[index] ?? null;
    const repeated = figure !== null && figures.filter((other) => other === figure).length > 1;
    return [item.id, `${figure ?? '—'}${repeated && typeof item.name === 'string' ? `（${item.name}）` : ''}`];
  }));
}

/**
 * 物流估重的说明随收费快照保存，其中用内部标识指明款式；显示时换成款号。
 * 说明的写法见 lib/price/external-order-charges.ts 的 weightItemLabel。
 */
export function describeWeightIssue(message: string, labels: ReadonlyMap<string, string>): string {
  return message.replace(/([^：、；\s]+?)(?=的纸张克重（|的产品结构未确定|分配数量无效，物流重量)/g, (itemKey) => {
    const label = labels.get(itemKey);
    return label ? `第 ${label} 款` : itemKey;
  });
}

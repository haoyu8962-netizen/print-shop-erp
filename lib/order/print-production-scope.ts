// 单人生产的纸面工序行：负责师傅之外，注明这项任务负责哪些图号；
// 改版任务另列每款本版要新增的数量，便于车间核对。
import { orderItemFigure } from './item-figure';

type AssignedJob = {
  workerName: string;
  status: string;
  snapshot: unknown;
};

type ScopeItem = {
  id: string;
  sequence: number;
  fig?: number | null;
};

type JobSnapshot = {
  items?: Array<{ id?: unknown }>;
  productionQuantities?: Record<string, unknown>;
};

function readSnapshot(value: unknown): JobSnapshot {
  return value && typeof value === 'object' ? (value as JobSnapshot) : {};
}

const formatQuantity = (value: number) => value.toLocaleString('zh-CN');

export function getAssignedLabel(job: AssignedJob, items: readonly ScopeItem[]): string {
  const snapshot = readSnapshot(job.snapshot);
  const ids = new Set((snapshot.items ?? []).flatMap((item) => typeof item?.id === 'string' ? [item.id] : []));
  const owned = items
    .filter((item) => ids.has(item.id))
    .sort((left, right) => left.sequence - right.sequence);
  const parts = [`生产师傅：${job.workerName}`];
  const quantities = snapshot.productionQuantities;
  if (job.status === 'CARRIED') {
    if (owned.length) parts.push(`图 ${figureRanges(owned)}`);
    parts.push('沿用已产，无新增生产');
  } else if (quantities && owned.length > 1) {
    parts.push(...formatAdditions(owned, quantities, owned.length === items.length));
  } else if (owned.length) {
    parts.push(`图 ${figureRanges(owned)}`);
  }
  return parts.join(' · ');
}

const figure = (item: ScopeItem) => orderItemFigure({ fig: item.fig ?? null, sequence: item.sequence });

/** 连续三个以上的图号写成起止，缩短款式多的工序行；中间缺号时不合并。 */
function figureRanges(items: readonly ScopeItem[]): string {
  const runs: number[][] = [];
  for (const value of items.map(figure)) {
    const run = runs.at(-1);
    if (run && run.at(-1) === value - 1) run.push(value);
    else runs.push([value]);
  }
  return runs.map((run) => run.length > 2 ? `${run[0]}–${run.at(-1)}` : run.join('、')).join('、');
}

/**
 * 数量相同的款式合写，没有新增的款式合成一句，避免逐款重复文字把工序行撑高。
 * 任务覆盖工单全部款式时，“其余图号”没有歧义，不再逐个列出。
 */
function formatAdditions(owned: readonly ScopeItem[], quantities: Record<string, unknown>, coversOrder: boolean): string[] {
  const groups = new Map<number, ScopeItem[]>();
  for (const item of owned) {
    const value = Number(quantities[item.id] ?? 0);
    const added = Number.isFinite(value) && value > 0 ? value : 0;
    groups.set(added, [...(groups.get(added) ?? []), item]);
  }
  const unchanged = groups.get(0) ?? [];
  groups.delete(0);
  const added = [...groups].map(([quantity, items]) => `${figureRanges(items)}：${items.length > 1 ? '各 ' : ''}${formatQuantity(quantity)}`);
  return [
    ...(added.length ? [`本次新增 图 ${added.join('；')}`] : []),
    ...(unchanged.length ? [coversOrder && added.length ? '其余图号无新增' : `图 ${figureRanges(unchanged)} 无新增`] : []),
  ];
}

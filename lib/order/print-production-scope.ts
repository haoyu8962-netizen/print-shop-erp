// 单人生产的纸面工序行：负责师傅之外，注明这项任务负责哪些图号；
// 改版任务另列每款本版要新增的数量，便于车间核对。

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
  const figure = (item: ScopeItem) => item.fig ?? item.sequence;
  const parts = [`生产师傅：${job.workerName}`];
  const quantities = snapshot.productionQuantities;
  if (job.status === 'CARRIED') {
    if (owned.length) parts.push(`图 ${owned.map(figure).join('、')}`);
    parts.push('沿用已产，无新增生产');
  } else if (quantities && owned.length > 1) {
    parts.push(owned.map((item) => {
      const added = Number(quantities[item.id] ?? 0);
      return Number.isFinite(added) && added > 0 ? `图 ${figure(item)} 新增 ${formatQuantity(added)}` : `图 ${figure(item)} 无新增`;
    }).join('、'));
  } else if (owned.length) {
    parts.push(`图 ${owned.map(figure).join('、')}`);
  }
  return parts.join(' · ');
}

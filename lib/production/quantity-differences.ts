import Decimal from 'decimal.js';
import type { ProductionJob } from '@/generated/prisma/client';
import { db } from '@/lib/db';
import { revisionProductionQuantities } from './revision-jobs';

type ProducedJob = Pick<ProductionJob, 'id' | 'workOrderVersion' | 'status' | 'label' | 'workerName' | 'completedQty' | 'snapshot'>;
type JobSnapshot = {
  fingerprint?: string;
  items?: Array<{ id: string; name: string; quantity: number }>;
  actualItemQuantities?: Record<string, string> | null;
  productionQuantities?: Record<string, string>;
  actualCarriedQuantities?: Record<string, string>;
  carriedQty?: string;
};

export type ProductionQuantityDifference = {
  key: string;
  label: string;
  workerName: string;
  /** 旧记录没有逐款数量时为空，只能核对各款合计。 */
  itemName: string | null;
  ordered: string;
  produced: string;
  /** produced 中由旧版工单生产的数量。 */
  carried: string;
};

/** 改版后沿用的旧版实际产量。 */
export function carriedProductionQuantity(snapshot: ProductionJob['snapshot']): string {
  const { actualCarriedQuantities, carriedQty } = (snapshot ?? {}) as JobSnapshot;
  return actualCarriedQuantities ? total(Object.values(actualCarriedQuantities)).toString() : carriedQty ?? '0';
}

/** 按工序和款式核对订购量与实际产量，只看当前版本中已完成或全部沿用的任务。 */
export function productionQuantityDifferences(jobs: readonly ProducedJob[], version: number): ProductionQuantityDifference[] {
  const earlier = jobs.filter(job => job.workOrderVersion < version);
  return jobs.filter(job => job.workOrderVersion === version && ['COMPLETED', 'CARRIED'].includes(job.status)).flatMap(job => {
    const snapshot = job.snapshot as JobSnapshot;
    const items = snapshot.items ?? [];
    const target = { fingerprint: snapshot.fingerprint ?? '', snapshot: job.snapshot as Parameters<typeof revisionProductionQuantities>[0]['snapshot'] };
    const carried = revisionProductionQuantities(target, earlier).actualQuantities;
    const own = ownQuantities(job);
    const row = { label: job.label, workerName: job.workerName };
    const rows = own
      ? items.map(item => ({ ...row, key: `${job.id}:${item.id}`, itemName: item.name, ordered: new Decimal(item.quantity), carried: new Decimal(carried[item.id]), produced: new Decimal(carried[item.id]).plus(own[item.id] ?? 0) }))
      : [{ ...row, key: job.id, itemName: null, ordered: total(items.map(item => item.quantity)), carried: total(Object.values(carried)), produced: total(Object.values(carried)).plus(job.completedQty?.toString() ?? 0) }];
    return rows.filter(item => !item.produced.eq(item.ordered))
      .map(item => ({ ...item, ordered: item.ordered.toString(), produced: item.produced.toString(), carried: item.carried.toString() }));
  });
}

export async function listProductionQuantityDifferences(orderId: string, version: number): Promise<ProductionQuantityDifference[]> {
  const jobs = await db.productionJob.findMany({ where: { orderId, workOrderVersion: { lte: version }, status: { in: ['COMPLETED', 'CARRIED'] } }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    select: { id: true, workOrderVersion: true, status: true, label: true, workerName: true, completedQty: true, snapshot: true } });
  return productionQuantityDifferences(jobs, version);
}

/** 当前版本新生产的逐款数量；旧记录的合计与计划不同又没有逐款数量时返回 null。 */
function ownQuantities(job: ProducedJob): Record<string, string> | null {
  if (job.status !== 'COMPLETED') return {};
  const { items = [], actualItemQuantities, productionQuantities } = job.snapshot as JobSnapshot;
  const completed = job.completedQty?.toString() ?? '0';
  if (items.length === 1) return { [items[0].id]: completed };
  const quantities = actualItemQuantities ?? productionQuantities ?? Object.fromEntries(items.map(item => [item.id, String(item.quantity)]));
  return total(Object.values(quantities)).eq(completed) ? quantities : null;
}

function total(values: readonly Decimal.Value[]): Decimal {
  return values.reduce<Decimal>((sum, value) => sum.plus(value), new Decimal(0));
}

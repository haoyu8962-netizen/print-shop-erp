import type { Prisma } from '@/generated/prisma/client';
import { ProductionInputError } from './input-error';

export type ProductionScope = { sourceKey: string; snapshot: Prisma.JsonValue };
/** Dependencies share a craft and physical style; unrelated crafts cannot block recovery. */
export function productionScopesOverlap(left: ProductionScope, right: ProductionScope) {
  function scope(job: ProductionScope) {
    const snapshot = job.snapshot as { lane?: string; items?: Array<{ id: string }> } | null;
    if (!snapshot || !Array.isArray(snapshot.items) || !snapshot.items.length || snapshot.items.some(item => typeof item.id !== 'string')) throw new ProductionInputError('原生产款式资料缺失，请先核对历史任务');
    return { lane: snapshot.lane ?? job.sourceKey.split(':').slice(0, -1).join(':'), ids: snapshot.items.map(item => item.id) };
  }
  const a = scope(left); const b = scope(right);
  return a.lane === b.lane && a.ids.some(id => b.ids.includes(id));
}

/** 任务可以开始生产的时间。只改资料的改版沿用原任务下发时间，其余任务取本版生产明细的创建时间。 */
export function productionStartedAt(job: { snapshot: Prisma.JsonValue; operation: { createdAt: Date } | null; progressStep: { createdAt: Date } | null }): Date | undefined {
  const inherited = (job.snapshot as Prisma.JsonObject | null)?.productionStartedAt;
  return typeof inherited === 'string' ? new Date(inherited) : job.operation?.createdAt ?? job.progressStep?.createdAt;
}

/** 后续版本同工序同款的待审数量申请；它与旧版核对互为前提，须先有结论。 */
export function findLaterQuantityRequest<T extends ProductionScope & { status: string; workOrderVersion: number }>(job: ProductionScope & { workOrderVersion: number }, jobs: readonly T[]): T | undefined {
  return jobs.find(next => next.status === 'REQUESTED' && next.workOrderVersion > job.workOrderVersion && productionScopesOverlap(job, next));
}

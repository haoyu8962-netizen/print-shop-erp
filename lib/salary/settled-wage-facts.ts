import type Decimal from 'decimal.js';
import { isCorrectedWage } from './daily-minimum';

type WageWithJob = {
  id: string; workDate: Date; snapshot: unknown;
  job: { workDate: Date | null; completedQty: Decimal.Value | null; completedAt: Date | null };
};
/** 一条已结算提成对应的生产登记。corrected 表示该日登记已更正为没有实际生产。 */
export type SettledWageFacts = { corrected: boolean; completedQty: string | null; completedAt: Date | null };

function currentWageFacts(wage: WageWithJob): SettledWageFacts {
  if (isCorrectedWage(wage.snapshot)) return { corrected: true, completedQty: null, completedAt: null };
  // 任务只保存最近一次登记；日期不同就不是这条提成的生产。
  if (wage.job.workDate?.getTime() !== wage.workDate.getTime()) return { corrected: false, completedQty: null, completedAt: null };
  return { corrected: false, completedQty: wage.job.completedQty?.toString() ?? null, completedAt: wage.job.completedAt };
}

/** 锁定时随工资编号一起保存，之后任务重新登记不影响已结算明细。 */
export function frozenWageFacts(wage: WageWithJob) {
  const facts = currentWageFacts(wage);
  return { ...facts, completedAt: facts.completedAt?.toISOString() ?? null };
}

/** 优先读锁定时保存的登记；早期结算没有保存，按提成行的更正标记和同日登记还原。 */
export function settledWageFacts(settlementSnapshot: unknown, wage: WageWithJob): SettledWageFacts {
  const rows = settlementSnapshot && typeof settlementSnapshot === 'object' && 'productionWages' in settlementSnapshot ? settlementSnapshot.productionWages : null;
  const frozen = Array.isArray(rows) ? rows.find(row => row?.id === wage.id) : null;
  if (!frozen || typeof frozen.corrected !== 'boolean') return currentWageFacts(wage);
  return { corrected: frozen.corrected, completedQty: frozen.completedQty ?? null, completedAt: frozen.completedAt ? new Date(frozen.completedAt) : null };
}

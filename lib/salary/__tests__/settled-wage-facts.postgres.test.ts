import { beforeAll, describe, expect, it, vi } from 'vitest';
import { db } from '@/lib/db';
import { assignedProduction, isolatedDatabase } from '@/lib/production/__tests__/fixtures/assigned-production';
import { getPieceworkSettlementDetail, lockPieceworkSettlement } from '../piecework-settlement';
import { buildPieceworkSettlementWorkbook, loadPieceworkSettlementExportData } from '../piecework-settlement-xlsx';
import { settledWageFacts } from '../settled-wage-facts';

vi.mock('server-only', () => ({}));
vi.mock('@/lib/notification/dispatch', () => ({ dispatchNotification: vi.fn() }));

const pg = isolatedDatabase ? describe : describe.skip;
const facts = assignedProduction('settled_wage_facts');
/** 其他套件不使用的日期。 */
const firstDay = '2026-11-14';
const nextDay = '2026-11-15';

async function settledFacts(settlementId: string, reporterId: string) {
  const own = await getPieceworkSettlementDetail(settlementId, { id: reporterId, role: 'WORKER' });
  const admin = await getPieceworkSettlementDetail(settlementId, { id: facts.admin.id, role: 'ADMIN' });
  const pick = (detail: typeof own) => detail!.productionWages.map(({ completedQty, completedAt, corrected }) => ({ completedQty, completedAt, corrected }));
  expect(pick(own)).toEqual(pick(admin));
  return pick(own);
}

pg.sequential('已结算提成的生产登记 · isolated PostgreSQL', { timeout: 60_000 }, () => {
  beforeAll(facts.createAccounts);

  it('首日更正并锁定后次日重新完工，首日明细与导出不带入次日的数量和时间', async () => {
    const worker = await facts.newWorker();
    const { jobs: [job] } = await facts.releasedOrder([worker], firstDay);
    await facts.register(job.id, 'BACKFILL', firstDay);
    await facts.correct(job.id);
    await facts.attendance(worker.id, firstDay);
    const first = await lockPieceworkSettlement({ reporterId: worker.id, workDate: firstDay, actor: facts.admin });
    expect(first.payableAmount).toBe('100.00');
    const before = await db.pieceworkSettlement.findUniqueOrThrow({ where: { id: first.id } });

    await facts.register(job.id, 'BACKFILL', nextDay);
    expect(await settledFacts(first.id, worker.id)).toEqual([{ corrected: true, completedQty: null, completedAt: null }]);
    expect(await db.pieceworkSettlement.findUniqueOrThrow({ where: { id: first.id } })).toEqual(before);

    const next = await lockPieceworkSettlement({ reporterId: worker.id, workDate: nextDay, actor: facts.admin });
    const { completedAt } = await facts.jobOf(job.id);
    expect(await settledFacts(next.id, worker.id)).toEqual([{ corrected: false, completedQty: '1000', completedAt }]);

    const exported = await loadPieceworkSettlementExportData({ from: firstDay, to: nextDay, workerId: worker.id });
    expect(exported.flatMap(row => row.productionWages.map(wage => ({ ...settledWageFacts(row.snapshot, wage), date: row.workDate.toISOString().slice(0, 10) })))).toEqual([
      { date: firstDay, corrected: true, completedQty: null, completedAt: null },
      { date: nextDay, corrected: false, completedQty: '1000', completedAt },
    ]);
    expect((await buildPieceworkSettlementWorkbook(exported)).subarray(0, 2).toString()).toBe('PK');
  });
});

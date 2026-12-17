import { beforeAll, describe, expect, it, vi } from 'vitest';
import { db } from '@/lib/db';
import { assignedProduction, isolatedDatabase } from '@/lib/production/__tests__/fixtures/assigned-production';
import { lockPieceworkSettlement, markPieceworkSettlementPaid } from '../piecework-settlement';
import { getSalaryIndexSummary } from '../summary';

vi.mock('server-only', () => ({}));
vi.mock('@/lib/notification/dispatch', () => ({ dispatchNotification: vi.fn() }));

const pg = isolatedDatabase ? describe : describe.skip;
const facts = assignedProduction('salary_summary');
/** 其他套件不使用的工作日。 */
const workDate = '2026-11-07';

/** 锁定一位出勤师傅的 100 元日薪，再把锁定时间放到没有其他数据的日期。 */
async function lockedAt(moment: string) {
  const worker = await facts.newWorker();
  await facts.attendance(worker.id, workDate);
  const settlement = await lockPieceworkSettlement({ reporterId: worker.id, workDate, actor: facts.admin });
  await db.pieceworkSettlement.update({ where: { id: settlement.id }, data: { lockedAt: new Date(moment) } });
  return settlement.id;
}

pg.sequential('薪资总览的今日结算 · isolated PostgreSQL', { timeout: 60_000 }, () => {
  beforeAll(facts.createAccounts);

  it('按上海当天的锁定时间统计以前工作日的工资，并扣除其中已发放的', async () => {
    const paid = await lockedAt('2021-03-05T00:00:00+08:00');
    await lockedAt('2021-03-05T23:59:59.999+08:00');
    await lockedAt('2021-03-04T23:59:59.999+08:00');
    await lockedAt('2021-03-06T00:00:00+08:00');
    const now = new Date('2021-03-05T07:30:00+08:00');

    expect((await getSalaryIndexSummary(now)).pieceworkToday).toEqual({ count: 2, payableTotal: '200.00', unpaidTotal: '200.00' });
    await markPieceworkSettlementPaid({ settlementId: paid, actor: facts.admin });
    expect((await getSalaryIndexSummary(now)).pieceworkToday).toEqual({ count: 2, payableTotal: '200.00', unpaidTotal: '100.00' });
  });
});

import { randomInt } from 'node:crypto';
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
/** 上海某天零点。每次运行另取一天，同一个库可以重复运行。 */
const midnight = Date.parse('2000-01-01T00:00:00+08:00') + randomInt(7_000) * 86_400_000;

/** 锁定一位出勤师傅的 100 元日薪，再把锁定时间移到零点后指定毫秒。 */
async function lockedAt(offset: number) {
  const worker = await facts.newWorker();
  await facts.attendance(worker.id, workDate);
  const settlement = await lockPieceworkSettlement({ reporterId: worker.id, workDate, actor: facts.admin });
  await db.pieceworkSettlement.update({ where: { id: settlement.id }, data: { lockedAt: new Date(midnight + offset) } });
  return settlement.id;
}

pg.sequential('薪资总览的今日结算 · isolated PostgreSQL', { timeout: 60_000 }, () => {
  beforeAll(facts.createAccounts);

  it('按上海当天的锁定时间统计以前工作日的工资，并扣除其中已发放的', async () => {
    const now = new Date(midnight + 7.5 * 3_600_000);
    expect((await getSalaryIndexSummary(now)).pieceworkToday).toEqual({ count: 0, payableTotal: '0.00', unpaidTotal: '0.00' });
    const paid = await lockedAt(0);
    await lockedAt(86_400_000 - 1);
    await lockedAt(-1);
    await lockedAt(86_400_000);

    expect((await getSalaryIndexSummary(now)).pieceworkToday).toEqual({ count: 2, payableTotal: '200.00', unpaidTotal: '200.00' });
    await markPieceworkSettlementPaid({ settlementId: paid, actor: facts.admin });
    expect((await getSalaryIndexSummary(now)).pieceworkToday).toEqual({ count: 2, payableTotal: '200.00', unpaidTotal: '100.00' });
  });
});

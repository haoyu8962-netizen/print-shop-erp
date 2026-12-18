import { beforeAll, describe, expect, it, vi } from 'vitest';
import { db } from '@/lib/db';
import { isolatedDatabase } from '@/lib/production/__tests__/fixtures/assigned-production';
import { scanProduction } from '@/lib/production/__tests__/fixtures/scan-production';
import { listOrderWages, reviewOrderWages } from '../order-wage-review';

vi.mock('server-only', () => ({}));
vi.mock('@/lib/notification/dispatch', () => ({ dispatchNotification: vi.fn() }));

const pg = isolatedDatabase ? describe : describe.skip;
const facts = scanProduction('wage_review');

/** 一道烫金工序由两位师傅各报一半，返回可以提交的核定内容。 */
async function pendingReview() {
  const workers = [await facts.newWorker('核定师傅甲'), await facts.newWorker('核定师傅乙')];
  const { orderId, operations } = await facts.releasedScanOrder([{ foilColors: ['亚金'], quantity: 2000, mode: 'SINGLE_STYLE', unitsPerPackage: 10 }]);
  const operationId = operations.foiling[0].id;
  for (const worker of workers) await facts.report(operationId, worker, 1000, 1000);
  const [wage] = await listOrderWages(orderId, facts.admin);
  return { operationId, revision: wage.revision, reason: '两位师傅平分提成', targets: wage.groups.map(group => ({ anchorId: group.anchorId, amount: '190' })) };
}
const savedFacts = async (operationId: string) => ({
  adjustments: await db.productionReport.count({ where: { operationId, entryType: 'ADJUSTMENT' } }),
  audits: await db.businessAuditLog.findMany({ where: { entityType: 'ProductionWageReview', entityId: { startsWith: `${operationId}:` } } }),
});

pg.sequential('工单提成核定重试 · isolated PostgreSQL', { timeout: 60_000 }, () => {
  beforeAll(facts.createAccounts);

  it('保存后原样重试视为同一次核定，不重复记账', async () => {
    const input = await pendingReview();
    const saved = await reviewOrderWages(input, facts.admin);
    const first = await savedFacts(input.operationId);
    expect(first.adjustments).toBe(2);
    expect(first.audits).toHaveLength(1);
    // 数据库返回的字段次序与提交时不同。
    const [target] = (first.audits[0].after as { targets: object[] }).targets;
    expect(Object.keys(target)).toEqual(['amount', 'anchorId']);

    await expect(reviewOrderWages(input, facts.admin)).resolves.toEqual(saved);
    // 明细次序和金额写法不同、金额相等时，仍是同一次核定。
    await expect(reviewOrderWages({ ...input, targets: [...input.targets].reverse().map(row => ({ ...row, amount: '190.00' })) }, facts.admin)).resolves.toEqual(saved);
    expect(await savedFacts(input.operationId)).toEqual(first);
  });

  it('同一次核定改了金额、原因或明细后重试，提示刷新，已保存的金额不变', async () => {
    const input = await pendingReview();
    await reviewOrderWages(input, facts.admin);
    const first = await savedFacts(input.operationId);
    const [target, other] = input.targets;
    for (const change of [
      { targets: [{ ...target, amount: '190.01' }, other] },
      { reason: '按实际数量重新分配' },
      { targets: [target] },
      { targets: [target, target] },
      { targets: [target, { ...other, anchorId: 'another-report' }] },
    ]) await expect(reviewOrderWages({ ...input, ...change }, facts.admin)).rejects.toThrow('这次核定已提交，请刷新后重新调整');
    expect(await savedFacts(input.operationId)).toEqual(first);
  });
});

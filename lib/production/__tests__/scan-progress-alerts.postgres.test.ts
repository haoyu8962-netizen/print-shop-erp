import { beforeAll, describe, expect, it, vi } from 'vitest';
import { deriveProductionProgressAnomalies } from '@/lib/notification/production-alerts';
import { getWorkOrderProgressByOrderIds, loadProductionAlertFacts } from '../work-order-progress-query';
import { isolatedDatabase } from './fixtures/assigned-production';
import { scanProduction } from './fixtures/scan-production';

vi.mock('server-only', () => ({}));
vi.mock('@/lib/notification/dispatch', () => ({ dispatchNotification: vi.fn() }));

const pg = isolatedDatabase ? describe : describe.skip;
const facts = scanProduction('scan_alert');

/** 与定时任务相同：逐页读取全部在产工单再推导，只取指定工单的结果。 */
async function alertsOf(orderId: string) {
  const found: Array<{ foiling: string; packing: string }> = [];
  let cursor: Awaited<ReturnType<typeof loadProductionAlertFacts>>['nextCursor'] | undefined;
  do {
    const page = await loadProductionAlertFacts({ orderLimit: 200, ...(cursor ? { cursor } : {}) });
    found.push(...deriveProductionProgressAnomalies(page.progress, page.stages).filter(row => row.orderId === orderId)
      .map(row => ({ foiling: row.foilingProgress, packing: row.packingProgress })));
    cursor = page.nextCursor;
  } while (cursor);
  return found;
}
const progressOf = async (orderId: string) => (await getWorkOrderProgressByOrderIds([orderId])).get(orderId)!;

pg.sequential('扫码进度提醒 · isolated PostgreSQL', { timeout: 60_000 }, () => {
  beforeAll(facts.createAccounts);

  it('纯彩印工单只有包装工序，报包装不提示烫金漏报', async () => {
    const packer = await facts.newPacker();
    const { orderId, operations } = await facts.releasedScanOrder([{ foilColors: [], quantity: 1000, mode: 'SINGLE_STYLE', unitsPerPackage: 10 }]);
    expect(operations.foiling).toEqual([]);
    await facts.report(operations.packing[0].id, packer, 10, 100);
    expect(await progressOf(orderId)).toMatchObject({ foilingProgress: '0', packingProgress: '100', packingAhead: false, packingOverLimit: false });
    expect(await alertsOf(orderId)).toEqual([]);
  });

  it('彩印款与烫金款同单，只有需要烫金的件数才要求先烫金', async () => {
    const [worker, packer] = [await facts.newWorker(), await facts.newPacker()];
    const { orderId, operations } = await facts.releasedScanOrder([
      { foilColors: [], quantity: 600, mode: 'SINGLE_STYLE', unitsPerPackage: 10 },
      { foilColors: ['亚金'], quantity: 400, mode: 'SINGLE_STYLE', unitsPerPackage: 10 },
    ]);
    await facts.report(operations.packing[0].id, packer, 60, 600);
    expect(await progressOf(orderId)).toMatchObject({ foilingProgress: '0', packingProgress: '600', packingAhead: false });
    expect(await alertsOf(orderId)).toEqual([]);
    await facts.report(operations.packing[1].id, packer, 10, 100);
    expect((await progressOf(orderId)).packingAhead).toBe(true);
    expect(await alertsOf(orderId)).toEqual([{ foiling: '0', packing: '700' }]);
    await facts.report(operations.foiling[0].id, worker, 100, 100);
    expect((await progressOf(orderId)).packingAhead).toBe(false);
  });

  it('只改交期换版后，提醒计入已承接的烫金和包装件数', async () => {
    const [worker, packer] = [await facts.newWorker(), await facts.newPacker()];
    const { orderId, operations } = await facts.releasedScanOrder([{ foilColors: ['亚金'], quantity: 1000, mode: 'SINGLE_STYLE', unitsPerPackage: 10 }]);
    await facts.report(operations.foiling[0].id, worker, 400, 400);
    await facts.report(operations.packing[0].id, packer, 5, 50);
    await facts.changePromisedDate(orderId, '2026-12-28');
    const [packing] = (await facts.currentOperations(orderId)).packing;
    expect(packing.carriedWorkOrderProgressQty.toString()).toBe('50');
    await facts.report(packing.id, packer, 10, 100);
    expect(await progressOf(orderId)).toMatchObject({ foilingProgress: '400', packingProgress: '150', packingAhead: false });
    expect(await alertsOf(orderId)).toEqual([]);
    // 累计包装超过累计烫金后才提示，数量与工单进度一致。
    await facts.report(packing.id, packer, 30, 300);
    expect(await progressOf(orderId)).toMatchObject({ foilingProgress: '400', packingProgress: '450', packingAhead: true });
    expect(await alertsOf(orderId)).toEqual([{ foiling: '400', packing: '450' }]);
  });

  it('换版前已经超过的包装进度，换版后不重复提示，补报烫金后再超过才提示', async () => {
    const [worker, packer] = [await facts.newWorker(), await facts.newPacker()];
    const { orderId, operations } = await facts.releasedScanOrder([{ foilColors: ['亚金'], quantity: 1000, mode: 'SINGLE_STYLE', unitsPerPackage: 10 }]);
    await facts.report(operations.packing[0].id, packer, 10, 100);
    expect(await alertsOf(orderId)).toEqual([{ foiling: '0', packing: '100' }]);
    await facts.changePromisedDate(orderId, '2026-12-29');
    const current = await facts.currentOperations(orderId);
    await facts.report(current.packing[0].id, packer, 5, 50);
    expect((await progressOf(orderId)).packingAhead).toBe(true);
    expect(await alertsOf(orderId)).toEqual([]);
    await facts.report(current.foiling[0].id, worker, 200, 200);
    await facts.report(current.packing[0].id, packer, 10, 100);
    expect(await alertsOf(orderId)).toEqual([{ foiling: '200', packing: '250' }]);
  });

  it('有烫金工序而未报烫金时，报包装仍提示核对', async () => {
    const packer = await facts.newPacker();
    const { orderId, operations } = await facts.releasedScanOrder([{ foilColors: ['亚金'], quantity: 1000, mode: 'SINGLE_STYLE', unitsPerPackage: 10 }]);
    await facts.report(operations.packing[0].id, packer, 10, 100);
    expect((await progressOf(orderId)).packingAhead).toBe(true);
    expect(await alertsOf(orderId)).toEqual([{ foiling: '0', packing: '100' }]);
  });
});

import AxeBuilder from '@axe-core/playwright';
import { expect, test } from '@playwright/test';
import { todayShanghai } from '../../lib/dashboard/shanghai-clock';
import { readWorkbookSheets } from '../durable/_xlsx';
import { prepareAssignedProduction, prepareScanProduction } from './_assigned-production';
import { login, withDb } from './_helpers';

type Row = { workerId: string; settlementId: string };

test('已锁定结算的明细数合计扫码报工与完工提成，列表、详情和导出一致', async ({ page }) => {
  test.setTimeout(240_000);
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const pastDay = '2026-11-28';
  const wageOnly = prepareAssignedProduction<Row>(`
    const worker = await facts.newWorker('只有完工提成');
    const { jobs: [job] } = await facts.releasedOrder([worker], '${pastDay}');
    await facts.register(job.id, 'BACKFILL', '${pastDay}');
    return { workerId: worker.id, settlementId: (await lockDay(worker.id, '${pastDay}')).id };`);
  // 扫码报工只能记在当天，锁定时刻取次日。
  const today = todayShanghai();
  const mixed = prepareScanProduction<Row>(`
    const worker = await facts.newWorker('两种记录都有');
    const scanned = await facts.releasedScanOrder([{ foilColors: ['亚金'], quantity: 1000, mode: 'SINGLE_STYLE', unitsPerPackage: 10 }]);
    await facts.report(scanned.operations.foiling[0].id, worker, 1000, 1000);
    for (let index = 0; index < 2; index += 1) {
      const { jobs: [job] } = await facts.releasedOrder([worker], '${today}');
      await facts.register(job.id, 'BACKFILL', '${today}');
    }
    const settlement = await lockDay(worker.id, '${today}', new Date(Date.parse('${today}T00:00:00+08:00') + 25 * 3_600_000));
    return { workerId: worker.id, settlementId: settlement.id };`);

  await login(page, { from: `/owner/salary/piecework?date=${pastDay}` });
  for (const [row, day, scans, wages] of [[wageOnly, pastDay, 0, 1], [mixed, today, 1, 2]] as const) {
    const saved = await withDb((db) => db.query<{ scans: number; wages: number }>(
      `SELECT (SELECT count(*)::integer FROM "PieceworkSettlementItem" WHERE "settlementId" = $1) AS scans,
              (SELECT count(*)::integer FROM "ProductionWage" WHERE "settlementId" = $1) AS wages`, [row.settlementId]));
    expect(saved.rows).toEqual([{ scans, wages }]);
    const count = scans + wages;

    await page.goto(`/owner/salary/piecework?date=${day}`);
    const table = page.getByRole('region', { name: '已锁定计件结算' });
    const listed = table.getByRole('row').filter({ hasText: row.workerId });
    await expect(listed.getByRole('cell').nth(1)).toHaveText(String(count));
    expect((await new AxeBuilder({ page }).include('main').analyze()).violations).toEqual([]);

    await listed.getByRole('link', { name: '核对明细', exact: true }).click();
    await expect(page).toHaveURL(new RegExp(`/owner/salary/piecework/${row.settlementId}`));
    await expect(page.getByText('明细数', { exact: true }).locator('..')).toContainText(`${count} 条`);

    const response = await page.request.get(`/api/salary/piecework-settlements/export?from=${day}&to=${day}&workerId=${row.workerId}`);
    expect(response.status()).toBe(200);
    const [summary, detail] = Object.values(readWorkbookSheets(await response.body()));
    expect(summary!.map((line) => line['报工条数'])).toEqual([String(count)]);
    expect(detail).toHaveLength(count);
  }
  expect(errors).toEqual([]);
});

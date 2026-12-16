import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import AxeBuilder from '@axe-core/playwright';
import { expect, test } from '@playwright/test';
import { prepareAssignedProduction } from './_assigned-production';
import { E2E_PASSWORD, login, withDb } from './_helpers';

const firstDay = '2026-11-14';
const nextDay = '2026-11-15';
type Prepared = { workerId: string; orderId: string; jobId: string; settlementId: string };

/** 首日登记更正后按出勤锁定，任务次日重新登记完工。 */
function correctedThenRegistered() {
  return prepareAssignedProduction<Prepared>(`
    const worker = await facts.newWorker('跨日更正师傅');
    const { orderId, jobs: [job] } = await facts.releasedOrder([worker], '${firstDay}');
    await facts.register(job.id, 'BACKFILL', '${firstDay}');
    await facts.correct(job.id);
    await facts.attendance(worker.id, '${firstDay}');
    const settlement = await lockDay(worker.id, '${firstDay}');
    await facts.register(job.id, 'BACKFILL', '${nextDay}');
    return { workerId: worker.id, orderId, jobId: job.id, settlementId: settlement.id };`);
}

test('首日更正已结算，次日误登记仍可在工单详情更正', async ({ page }) => {
  test.setTimeout(180_000);
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  const row = correctedThenRegistered();
  const wages = () => withDb(async db => (await db.query(`SELECT "workDate"::text AS day, amount::text, "settlementId" IS NOT NULL AS settled FROM "ProductionWage" WHERE "jobId" = $1 ORDER BY "workDate"`, [row.jobId])).rows);
  expect(await wages()).toEqual([{ day: firstDay, amount: '0.00', settled: true }, { day: nextDay, amount: '200.00', settled: false }]);
  await login(page, { from: `/orders/${row.orderId}` });
  const job = page.locator(`[id="production-job-${row.jobId}"]`);
  await job.getByRole('button', { name: '更正误登记' }).click();
  const dialog = page.getByRole('alertdialog');
  await dialog.getByLabel(/误登记原因/).fill('次日也没有实际生产');
  await dialog.getByRole('button', { name: '更正误登记', exact: true }).click();
  await expect.poll(wages).toEqual([{ day: firstDay, amount: '0.00', settled: true }, { day: nextDay, amount: '0.00', settled: false }]);
  await page.reload();
  await expect(job).toContainText('生产中');
  await expect(job.getByRole('button', { name: '更正误登记' })).toHaveCount(0);
  expect(await withDb(async db => (await db.query(`SELECT "payableAmount"::text AS payable, status::text FROM "PieceworkSettlement" WHERE id = $1`, [row.settlementId])).rows)).toEqual([{ payable: '100.00', status: 'LOCKED' }]);
  expect(errors).toEqual([]);
});

test('首日更正并结算后次日重新完工：两端明细与导出都不带入次日数量', async ({ page, browser }) => {
  test.setTimeout(180_000);
  const errors: string[] = [];
  const row = correctedThenRegistered();
  await withDb(db => db.query(`UPDATE "User" SET password = (SELECT password FROM "User" WHERE username = 'e2e-worker-hand') WHERE id = $1`, [row.workerId]));
  const worker = await (await browser.newContext({ viewport: { width: 375, height: 812 } })).newPage();
  for (const current of [page, worker]) {
    current.on('pageerror', error => errors.push(error.message));
    await current.emulateMedia({ reducedMotion: 'reduce' });
  }
  await login(page, { from: `/owner/salary/piecework/${row.settlementId}` });
  await login(worker, { username: row.workerId, password: E2E_PASSWORD, from: `/worker/salary/${row.settlementId}` });
  for (const current of [page, worker]) {
    const wages = current.locator('section').filter({ has: current.getByRole('heading', { name: '完工提成明细（1）' }) });
    await wages.locator('summary').click();
    await expect(wages).toContainText('该日登记已更正，没有实际生产');
    await expect(wages).not.toContainText('工序完工数量');
    await expect.poll(() => current.evaluate(() => document.getAnimations().filter(a => a.playState === 'running' || a.pending).length)).toBe(0);
    expect((await new AxeBuilder({ page: current }).include('main').analyze()).violations).toEqual([]);
  }
  const response = await page.request.get(`/api/salary/piecework-settlements/export?from=${firstDay}&to=${firstDay}&workerId=${row.workerId}`);
  expect(response.status()).toBe(200);
  const file = test.info().outputPath('settlement.xlsx');
  writeFileSync(file, await response.body());
  const detail = execFileSync('unzip', ['-p', file, 'xl/worksheets/sheet2.xml'], { encoding: 'utf8' });
  expect(detail).toContain('已更正，没有实际生产');
  expect(detail).not.toContain('<v>1000</v>');
  expect(errors).toEqual([]);
  await worker.context().close();
});

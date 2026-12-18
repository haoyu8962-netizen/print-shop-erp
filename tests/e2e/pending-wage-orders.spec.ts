import AxeBuilder from '@axe-core/playwright';
import { expect, test } from '@playwright/test';
import { prepareAssignedProduction } from './_assigned-production';
import { E2E_PASSWORD, E2E_USERS, login, withDb } from './_helpers';

/** 其他套件不使用的日期。 */
const WORK_DAY = '2026-11-27';

type Pending = { orderId: string; jobId: string; workerName: string };

test('按待补录提成筛选时，列表写明每笔待补发工资并能定位到对应生产记录', async ({ page }) => {
  test.setTimeout(240_000);
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const orders = prepareAssignedProduction<{ salesId: string; late: Pending; raised: Pending & { helperName: string } }>(`
    const { allocateProductionWages } = require('./lib/salary/production-wages.ts');
    const { randomUUID } = require('node:crypto');
    const [worker, helper] = [await facts.newWorker('补发师傅'), await facts.newWorker('协作师傅')];
    const [raised, late, paid] = [await facts.releasedOrder([worker], '${WORK_DAY}'), await facts.releasedOrder([worker], '${WORK_DAY}'), await facts.releasedOrder([await facts.newWorker()], '${WORK_DAY}')];
    await facts.register(raised.jobs[0].id, 'BACKFILL', '${WORK_DAY}');
    await facts.attendance(helper.id, '${WORK_DAY}');
    await lockDay(worker.id, '${WORK_DAY}');
    await lockDay(helper.id, '${WORK_DAY}');
    await facts.register(late.jobs[0].id, 'BACKFILL', '${WORK_DAY}', { confirmedSettledDay: true });
    const wage = await db.productionWage.findFirstOrThrow({ where: { jobId: raised.jobs[0].id } });
    await allocateProductionWages({ jobId: raised.jobs[0].id, requestKey: randomUUID(), reason: '核对后补登协作提成', allocations: [
      { workerId: worker.id, amount: wage.amount.toFixed(2), expectedRevision: wage.revision, expectedSettledAmount: wage.amount.toFixed(2) },
      { workerId: helper.id, amount: '15.00', expectedRevision: -1, expectedSettledAmount: '0.00' }] }, facts.admin);
    await facts.register(paid.jobs[0].id, 'BACKFILL', '${WORK_DAY}');
    return { salesId: facts.sales.id, late: { orderId: late.orderId, jobId: late.jobs[0].id, workerName: '补发师傅' },
      raised: { orderId: raised.orderId, jobId: raised.jobs[0].id, workerName: '补发师傅', helperName: '协作师傅' } };
  `);
  const saved = await withDb((db) => db.query<{ jobId: string; status: string; wages: number }>(
    `SELECT review."jobId", review.status, (SELECT count(*)::integer FROM "ProductionWage" wage WHERE wage."jobId" = review."jobId") AS wages
       FROM "ProductionFactReview" review WHERE review."jobId" = ANY($1)`, [[orders.late.jobId, orders.raised.jobId]]));
  expect(saved.rows).toEqual([{ jobId: orders.late.jobId, status: 'WAGES_DUE', wages: 0 }]);

  const filtered = `/orders?queue=all&submitterId=${orders.salesId}&pendingWages=yes`;
  await login(page, { from: filtered, username: E2E_USERS.owner!.username, password: E2E_PASSWORD });
  const rows = page.getByRole('list', { name: '管理端工单列表', exact: true }).locator(':scope > li');
  const row = (orderId: string) => page.locator(`li[data-order-id="${orderId}"]`);
  await expect(rows).toHaveCount(2);

  const lateLink = row(orders.late.orderId).getByRole('link', { name: /^待补发/ });
  await expect(lateLink).toHaveCount(1);
  await expect(lateLink).toContainText(`v1 · ${orders.late.workerName}`);
  await expect(lateLink).toHaveAttribute('href', `/orders/${orders.late.orderId}#production-job-${orders.late.jobId}`);
  // 只有协作师傅的提成待补发，不能写成生产师傅。
  const raisedLink = row(orders.raised.orderId).getByRole('link', { name: /^待补发/ });
  await expect(raisedLink).toHaveCount(1);
  await expect(raisedLink).toContainText(`v1 · ${orders.raised.helperName}`);
  await expect(raisedLink).toHaveAttribute('href', `/orders/${orders.raised.orderId}#production-job-${orders.raised.jobId}`);
  await expect(rows.getByRole('link', { name: '待补录提成', exact: true })).toHaveCount(0);

  for (const width of [390, 1280]) {
    for (const dark of [false, true]) {
      await page.setViewportSize({ width, height: 800 });
      await page.evaluate((value) => document.documentElement.classList.toggle('dark', value), dark);
      await expect.poll(() => page.evaluate(() => document.getAnimations().filter((item) => item.playState === 'running' || item.pending).length)).toBe(0);
      await expect(lateLink).toBeInViewport();
      // 桌面精确指针下，工单行内允许 24px 的紧凑目标。
      expect((await lateLink.boundingBox())!.height).toBeGreaterThanOrEqual(width === 390 ? 44 : 24);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      expect((await new AxeBuilder({ page }).include('[data-slot="admin-order-workspace-list"]').analyze()).violations).toEqual([]);
      await page.screenshot({ path: test.info().outputPath(`list-${width}-${dark ? 'dark' : 'light'}.png`) });
    }
  }

  await page.evaluate(() => document.documentElement.classList.remove('dark'));
  await lateLink.click();
  await expect(page).toHaveURL(new RegExp(`/orders/${orders.late.orderId}#production-job-${orders.late.jobId}$`));
  const job = page.locator(`[id="production-job-${orders.late.jobId}"]`);
  await expect(job).toHaveAttribute('open');
  await expect(job).toContainText('本次工资待补发');
  const summary = job.locator('summary').first();
  await summary.click();
  await expect(job).not.toHaveAttribute('open');
  await expect(summary).toContainText('工资待补发');
  await summary.click();

  // 据证关闭后，列表不再列出这张工单。
  await job.getByLabel('核对依据').fill('已凭签收单线下付清');
  await job.getByRole('button', { name: '据证关闭待补工资' }).click();
  await expect(summary).not.toContainText('工资待补发');
  expect((await withDb((db) => db.query('SELECT status FROM "ProductionFactReview" WHERE "jobId" = $1', [orders.late.jobId]))).rows).toEqual([{ status: 'DISMISSED' }]);
  await page.goto(filtered);
  await expect(rows).toHaveCount(1);
  await expect(rows).toHaveAttribute('data-order-id', orders.raised.orderId);
  expect(errors).toEqual([]);
});

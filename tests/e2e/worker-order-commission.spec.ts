import AxeBuilder from '@axe-core/playwright';
import { expect, test } from '@playwright/test';
import { prepareAssignedProduction } from './_assigned-production';
import { E2E_PASSWORD, login, withDb } from './_helpers';

test('师傅工单卡片：协作提成计入合计，待核定与待补发不显示成零元', async ({ page }) => {
  test.setTimeout(180_000);
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const day = '2026-11-12';
  const orders = prepareAssignedProduction<{ workerId: string; shared: string; late: string; unpriced: string }>(`
    const { allocateProductionWages } = require('./lib/salary/production-wages.ts');
    const worker = await facts.newWorker('甲师傅'); const other = await facts.newWorker('乙师傅');
    const allocate = async (jobId, amounts) => allocateProductionWages({ jobId, requestKey: require('node:crypto').randomUUID(), reason: '核对提成', allocations: await Promise.all(amounts.map(async ([workerId, amount]) => (
      { workerId, amount, expectedRevision: (await db.productionWage.findFirst({ where: { jobId, workerId } }))?.revision ?? -1 }))) }, facts.admin);
    const shared = await facts.releasedOrder([worker, other], '${day}');
    for (const job of shared.jobs) await facts.register(job.id, 'BACKFILL', '${day}');
    await allocate(shared.jobs[0].id, [[worker.id, '120']]);
    await allocate(shared.jobs[1].id, [[other.id, '170'], [worker.id, '15']]);
    await lockDay(worker.id, '${day}');
    const late = await facts.releasedOrder([worker], '${day}');
    await facts.register(late.jobs[0].id, 'BACKFILL', '${day}', { confirmedSettledDay: true });
    const unpriced = await facts.releasedOrder([worker], '${day}');
    await db.productionJob.update({ where: { id: unpriced.jobs[0].id }, data: { manualPricing: true } });
    await facts.register(unpriced.jobs[0].id, 'BACKFILL', '2026-11-13');
    return { workerId: worker.id, shared: shared.orderId, late: late.orderId, unpriced: unpriced.orderId };`);
  await withDb(db => db.query(`UPDATE "User" SET password = (SELECT password FROM "User" WHERE username = 'e2e-worker-hand') WHERE id = $1`, [orders.workerId]));
  await login(page, { username: orders.workerId, password: E2E_PASSWORD, from: '/worker/orders' });
  const card = (id: string) => page.locator(`a[href="/worker/orders/${id}"]`);
  await expect(card(orders.shared)).toContainText('1/1 已完成');
  await expect(card(orders.shared)).toContainText('135.00');
  await expect(card(orders.late)).toContainText('1/1 已完成');
  await expect(card(orders.late)).toContainText('工资待补发');
  await expect(card(orders.late)).not.toContainText('0.00');
  await expect(card(orders.unpriced)).toContainText('提成待核定');
  await expect(card(orders.unpriced)).not.toContainText('0.00');
  for (const width of [320, 1280]) {
    for (const dark of [false, true]) {
      await page.setViewportSize({ width, height: 800 });
      await page.evaluate(value => document.documentElement.classList.toggle('dark', value), dark);
      await expect.poll(() => page.evaluate(() => document.getAnimations().filter(a => a.playState === 'running' || a.pending).length)).toBe(0);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      expect((await new AxeBuilder({ page }).include('main').analyze()).violations).toEqual([]);
      await page.screenshot({ path: test.info().outputPath(`${width}-${dark ? 'dark' : 'light'}.png`) });
    }
  }
  expect(errors).toEqual([]);
});

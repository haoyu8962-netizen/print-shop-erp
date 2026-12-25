import AxeBuilder from '@axe-core/playwright';
import { expect, test } from '@playwright/test';
import { formatYmd } from '../../lib/format/dates';
import { prepareAssignedProduction } from './_assigned-production';
import { E2E_PASSWORD, login, withDb } from './_helpers';

const correctedDay = '2026-11-29';
const producedDay = '2026-11-30';

test('更正为没有实际生产的登记不再列为待结算，实际生产的零元提成仍列出', async ({ page }) => {
  test.setTimeout(180_000);
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const row = prepareAssignedProduction<{ corrected: string; mixed: string; correctedJob: string; producedJob: string }>(`
    const { allocateProductionWages } = require('./lib/salary/production-wages.ts');
    const correctedOn = async (worker) => {
      const { jobs: [job] } = await facts.releasedOrder([worker], '${correctedDay}');
      await facts.register(job.id, 'BACKFILL', '${correctedDay}');
      await facts.correct(job.id);
      return job.id;
    };
    const [corrected, mixed] = [await facts.newWorker('只有误登记'), await facts.newWorker('另有实际生产')];
    const correctedJob = await correctedOn(corrected);
    await correctedOn(mixed);
    const { jobs: [produced] } = await facts.releasedOrder([mixed], '${producedDay}');
    await facts.register(produced.id, 'BACKFILL', '${producedDay}');
    const wage = await db.productionWage.findFirstOrThrow({ where: { jobId: produced.id } });
    await allocateProductionWages({ jobId: produced.id, requestKey: 'e2e-zero-' + wage.id, reason: '本次不计提成', allocations: [{ workerId: mixed.id, amount: '0', expectedRevision: wage.revision }] }, facts.admin);
    return { corrected: corrected.id, mixed: mixed.id, correctedJob, producedJob: produced.id };`);
  await withDb((db) => db.query(`UPDATE "User" SET password = (SELECT password FROM "User" WHERE username = 'e2e-worker-hand') WHERE id = ANY($1)`, [[row.corrected, row.mixed]]));
  const pending = page.getByRole('heading', { name: '完工提成 · 待结算' });
  const summary = page.getByRole('heading', { name: /^已结算工资/ });

  await login(page, { username: row.mixed, password: E2E_PASSWORD, from: '/worker/salary' });
  const items = page.locator('section').filter({ has: pending }).getByRole('listitem');
  await expect(items).toHaveCount(1);
  await expect(items).toContainText(formatYmd(producedDay));
  await expect(items).toContainText('0.00');

  await page.context().clearCookies();
  await login(page, { username: row.corrected, password: E2E_PASSWORD, from: `/worker/salary?from=${correctedDay}&to=${correctedDay}` });
  await expect(summary).toBeVisible();
  await expect(page.getByText('暂无已结算工资', { exact: true })).toBeVisible();
  await expect(page.getByLabel('生产工资')).toHaveCount(0);
  await expect(pending).toHaveCount(0);
  expect((await new AxeBuilder({ page }).include('main').analyze()).violations).toEqual([]);

  // 更正前后的记录仍保留，供核对来源。
  const kept = await withDb((db) => db.query<{ amount: string; entries: string[]; settled: boolean }>(
    `SELECT wage.amount::text, wage."settlementId" IS NOT NULL AS settled,
            ARRAY(SELECT entry.amount::text FROM "ProductionWageEntry" entry WHERE entry."wageId" = wage.id ORDER BY entry.amount DESC) AS entries
       FROM "ProductionWage" wage WHERE wage."jobId" = $1`, [row.correctedJob]));
  expect(kept.rows).toEqual([{ amount: '0.00', settled: false, entries: ['200.00', '-200.00'] }]);
  expect(errors).toEqual([]);
});

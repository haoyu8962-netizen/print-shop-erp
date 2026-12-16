import { expect, test } from '@playwright/test';
import { prepareAssignedProduction } from './_assigned-production';
import { login, withDb } from './_helpers';

test('师傅调为销售后，管理员仍可补录原提成并锁定原工作日工资', async ({ page }) => {
  test.setTimeout(180_000);
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  const day = '2026-11-16';
  const row = prepareAssignedProduction<{ workerId: string; orderId: string; jobId: string }>(`
    const { updateUser } = require('./lib/account.ts');
    const worker = await facts.newWorker('调岗师傅');
    const { orderId, jobs: [job] } = await facts.releasedOrder([worker], '${day}');
    await db.productionJob.update({ where: { id: job.id }, data: { manualPricing: true } });
    await facts.register(job.id, 'BACKFILL', '${day}');
    await updateUser(worker.id, { displayName: '调岗师傅', role: 'SALES' }, facts.admin);
    return { workerId: worker.id, orderId, jobId: job.id };`);
  await login(page, { from: `/orders/${row.orderId}` });
  const panel = page.getByRole('region', { name: '生产安排与提成' });
  await panel.getByLabel('调岗师傅最终提成（元）').fill('125');
  await panel.getByLabel('金额依据').fill('按重做数量核定');
  await panel.getByRole('button', { name: '核对提成' }).click();
  await expect(panel.getByRole('region', { name: '核对提成金额' })).toContainText('调岗师傅：待补录 → ¥ 125.00');
  await panel.getByRole('button', { name: '登记提成', exact: true }).click();
  await expect.poll(() => withDb(async db => (await db.query(`SELECT amount::text FROM "ProductionWage" WHERE "jobId" = $1`, [row.jobId])).rows)).toEqual([{ amount: '125.00' }]);

  await page.goto(`/owner/salary/piecework?date=${day}`);
  const candidate = page.locator('tr').filter({ hasText: row.workerId });
  await expect(candidate).toContainText('125.00');
  await candidate.getByRole('button', { name: '锁定结算', exact: true }).click();
  await page.getByRole('alertdialog').getByRole('button', { name: '锁定结算', exact: true }).click();
  await expect.poll(() => withDb(async db => (await db.query(`SELECT status::text, "payableAmount"::text AS payable FROM "PieceworkSettlement" WHERE "reporterId" = $1`, [row.workerId])).rows)).toEqual([{ status: 'LOCKED', payable: '125.00' }]);
  expect(errors).toEqual([]);
});

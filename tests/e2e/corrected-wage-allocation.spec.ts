import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { todayShanghai } from '../../lib/dashboard/shanghai-clock';
import { seedProductionDispatchFixture } from '../visual/production-dispatch-fixture';
import { E2E_PASSWORD, login, withDb } from './_helpers';

test('误登记更正后重新核定提成：未参加人员不得保底，确认重新参加后才恢复', async ({ page }) => {
  test.setTimeout(180_000);
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  const date = todayShanghai();
  const fixture = await seedProductionDispatchFixture();
  const token = randomUUID().slice(0, 8);
  const ownerId = `wage-owner-${token}`; const helperId = `wage-helper-${token}`;
  const ownerName = `负责师傅${token}`; const helperName = `协作师傅${token}`;
  await withDb(async db => {
    for (const [id, name] of [[ownerId, ownerName], [helperId, helperName]]) await db.query(`INSERT INTO "User" (id, username, password, "displayName", role, "workerType", "machineType", "employmentType", "updatedAt") SELECT $1::text, $1::text::citext, password, $2, 'WORKER', 'MACHINE', 'HAND_PRESS', 'FULL_TIME', now() FROM "User" WHERE username='e2e-worker-hand'`, [id, name]);
  });
  await login(page, { username: 'e2e-owner', password: E2E_PASSWORD, from: `/orders/production?ids=${fixture.id}` });
  await page.getByRole('combobox', { name: '局部烫金 · 1000 个' }).selectOption(ownerId);
  await page.getByRole('button', { name: '核对排单' }).click();
  await page.getByRole('button', { name: '发布排单', exact: true }).click();
  await expect(page.getByRole('status')).toContainText('已安排 1 张工单');
  const jobId = await withDb(async db => (await db.query<{ id: string }>('SELECT id FROM "ProductionJob" WHERE "orderId"=$1 AND "workerId"=$2', [fixture.id, ownerId])).rows[0]!.id);
  const job = page.locator(`[id="production-job-${jobId}"]`);
  const wages = () => withDb(async db => (await db.query(`SELECT "workerId", amount::text, snapshot ? 'correction' AS corrected, snapshot ? 'rejoined' AS rejoined FROM "ProductionWage" WHERE "jobId"=$1 ORDER BY "workerId" DESC`, [jobId])).rows);
  async function backfill(reason: string) {
    await job.getByLabel('实际生产日期').fill(date);
    await job.getByLabel('核定或补登记说明').fill(reason);
    await job.getByRole('button', { name: '补登记完成', exact: true }).click();
    await expect(job.getByRole('heading', { name: '登记最终提成' })).toBeVisible();
  }
  async function submitWages(reason: string) {
    await job.getByLabel('金额依据').fill(reason);
    await job.getByRole('button', { name: '核对提成', exact: true }).click();
    await job.getByRole('button', { name: '登记提成', exact: true }).click();
  }

  await page.goto(`/orders/${fixture.id}#production-job-${jobId}`);
  await backfill('首次登记');
  await job.getByLabel(`${ownerName}最终提成（元）`).fill('180');
  await job.getByRole('button', { name: '添加协作师傅提成' }).click();
  await job.getByRole('combobox', { name: '参与师傅 2' }).selectOption(helperId);
  await job.getByLabel(`${helperName}最终提成（元）`).fill('20');
  await submitWages('两人协作');
  await expect.poll(wages).toEqual([{ workerId: ownerId, amount: '180.00', corrected: false, rejoined: false }, { workerId: helperId, amount: '20.00', corrected: false, rejoined: false }]);

  await job.getByRole('button', { name: '更正误登记', exact: true }).click();
  const dialog = page.getByRole('alertdialog');
  await dialog.getByLabel('误登记原因').fill('整单没有实际生产');
  await dialog.getByRole('button', { name: '更正误登记', exact: true }).click();
  await expect.poll(wages).toEqual([{ workerId: ownerId, amount: '0.00', corrected: true, rejoined: false }, { workerId: helperId, amount: '0.00', corrected: true, rejoined: false }]);
  await page.reload();
  await backfill('负责师傅独自重新生产');

  const rejoin = job.getByRole('checkbox', { name: new RegExp(`确认 ${helperName} 重新参加`) });
  await expect(rejoin).not.toBeChecked();
  await expect(job.getByLabel(`${helperName}最终提成（元）`)).toHaveCount(0);
  await job.getByLabel(`${ownerName}最终提成（元）`).fill('190');
  await submitWages('仅负责师傅参加');
  await expect.poll(wages).toEqual([{ workerId: ownerId, amount: '190.00', corrected: false, rejoined: false }, { workerId: helperId, amount: '0.00', corrected: true, rejoined: false }]);

  await page.goto(`/owner/salary/piecework?date=${date}`);
  await expect(page.locator('tr').filter({ hasText: ownerId })).toContainText('190.00');
  await expect(page.locator('tr').filter({ hasText: helperId })).toHaveCount(0);

  await page.goto(`/orders/${fixture.id}#production-job-${jobId}`);
  await rejoin.click();
  await submitWages('核实协作师傅当天重新参加');
  await expect.poll(wages).toEqual([{ workerId: ownerId, amount: '190.00', corrected: false, rejoined: false }, { workerId: helperId, amount: '0.00', corrected: false, rejoined: true }]);

  await page.goto(`/owner/salary/piecework?date=${date}`);
  // 当日工资不能锁定；锁定金额由 corrected-allocation.postgres.test.ts 覆盖。
  await expect(page.locator('tr').filter({ hasText: helperId })).toContainText('100.00');
  expect(errors).toEqual([]);
});

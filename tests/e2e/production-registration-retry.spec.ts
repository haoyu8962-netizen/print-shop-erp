import { expect, test } from '@playwright/test';
import { prepareAssignedProduction } from './_assigned-production';
import { E2E_PASSWORD, E2E_USERS, login, withDb } from './_helpers';

test('逐款数量与合计不一致时保留管理员填写的全部内容，改正后一次登记成功', async ({ page }) => {
  test.setTimeout(120_000);
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  const { orderId, jobId } = prepareAssignedProduction<{ orderId: string; jobId: string }>(`
    const worker = await facts.newWorker('两款补登记师傅');
    const released = await facts.releasedStyles([{ worker, foilColors: ['亚金'] }, { worker, foilColors: ['红金'] }], '2026-11-12');
    return { orderId: released.orderId, jobId: released.jobs[0].id };
  `);
  const facts = () => withDb(async db => (await db.query<{ status: string; total: string | null; items: Record<string, string> | null; day: string | null }>(
    `SELECT status::text, "completedQty"::int::text AS total, snapshot->'actualItemQuantities' AS items, "workDate"::text AS day FROM "ProductionJob" WHERE id=$1`, [jobId])).rows[0]);

  await login(page, { from: `/orders/${orderId}#detail-production-records` });
  const job = page.locator(`[id="production-job-${jobId}"]`);
  await job.getByLabel('完成数量', { exact: true }).fill('1990');
  await job.getByLabel('实际生产日期').fill('2026-11-12');
  await job.getByLabel('验收款1', { exact: true }).fill('980');
  await job.getByLabel('验收款2', { exact: true }).fill('1000');
  await job.getByLabel('核定或补登记说明').fill('按车间原始数据补登记');
  await job.getByRole('button', { name: '补登记完成' }).click();
  await expect(job.getByRole('status')).toContainText('合计');
  await expect(job.getByRole('button', { name: '补登记完成' })).toBeEnabled();
  await expect(job.getByLabel('完成数量', { exact: true })).toHaveValue('1990');
  await expect(job.getByLabel('验收款1', { exact: true })).toHaveValue('980');
  await expect(job.getByLabel('验收款2', { exact: true })).toHaveValue('1000');
  await expect(job.getByLabel('实际生产日期')).toHaveValue('2026-11-12');
  await expect(job.getByLabel('核定或补登记说明')).toHaveValue('按车间原始数据补登记');
  expect(await facts()).toMatchObject({ status: 'PENDING', total: null });

  await job.getByLabel('验收款1', { exact: true }).fill('990');
  await job.getByRole('button', { name: '补登记完成' }).click();
  await expect(job.getByText('已登记完成', { exact: true })).toBeVisible();
  const saved = await facts();
  expect(saved).toMatchObject({ status: 'COMPLETED', total: '1990', day: '2026-11-12' });
  expect(Object.values(saved.items!).map(Number).sort()).toEqual([1000, 990].sort());
  expect(errors).toEqual([]);
});

test('记录未生产依据没有保存成功时，填写的依据和勾选都保留', async ({ page }) => {
  test.setTimeout(120_000);
  const { orderId, jobId } = prepareAssignedProduction<{ orderId: string; jobId: string }>(`
    const worker = await facts.newWorker('未生产核实师傅');
    const released = await facts.releasedStyles([{ worker, foilColors: ['亚金'] }], '2026-11-12');
    return { orderId: released.orderId, jobId: released.jobs[0].id };
  `);
  await login(page, { from: `/orders/${orderId}#detail-production-records` });
  const form = page.locator(`[id="production-job-${jobId}"]`).locator('form').filter({ has: page.getByRole('button', { name: '记录未生产依据' }) });
  await form.getByLabel('核对依据').fill('车间确认没有开机');
  await form.getByRole('checkbox', { name: '已核实该次任务没有实际生产' }).click();
  // 页面打开后任务被更新，本次提交会被拒绝。
  await withDb(db => db.query('UPDATE "ProductionJob" SET revision = revision + 1 WHERE id=$1', [jobId]));
  await form.getByRole('button', { name: '记录未生产依据' }).click();
  await expect(form.getByRole('status')).toContainText('刷新');
  await expect(form.getByLabel('核对依据')).toHaveValue('车间确认没有开机');
  await expect(form.getByRole('checkbox', { name: '已核实该次任务没有实际生产' })).toBeChecked();
});

test('师傅上报数量没有提交成功时，填写的数量和原因都保留', async ({ page }) => {
  test.setTimeout(120_000);
  const { jobId, workerId } = prepareAssignedProduction<{ jobId: string; workerId: string }>(`
    const worker = await facts.newWorker('数量上报师傅');
    const released = await facts.releasedStyles([{ worker, foilColors: ['亚金'] }], '2026-11-12');
    return { jobId: released.jobs[0].id, workerId: worker.id };
  `);
  const username = await withDb(async db => (await db.query<{ username: string }>(
    'UPDATE "User" SET password=(SELECT password FROM "User" WHERE username=$2) WHERE id=$1 RETURNING username', [workerId, E2E_USERS.workerHandPress.username])).rows[0].username);
  await login(page, { from: `/worker/tasks/${jobId}`, username, password: E2E_PASSWORD });
  await page.getByText('实际数量与计划不一致？上报数量').click();
  await page.getByLabel('实际完成数量').fill('990');
  await page.getByLabel('数量修改原因').fill('核实后少十个');
  // 页面打开后任务被更新，本次提交会被拒绝。
  await withDb(db => db.query('UPDATE "ProductionJob" SET revision = revision + 1 WHERE id=$1', [jobId]));
  await page.getByRole('button', { name: '提交数量审批', exact: true }).click();
  await expect(page.getByRole('status').filter({ hasText: '刷新' })).toBeVisible();
  await expect(page.getByLabel('实际完成数量')).toHaveValue('990');
  await expect(page.getByLabel('数量修改原因')).toHaveValue('核实后少十个');
});

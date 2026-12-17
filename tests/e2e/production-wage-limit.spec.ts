import { expect, test } from '@playwright/test';
import { prepareAssignedProduction } from './_assigned-production';
import { E2E_PASSWORD, E2E_USERS, login, withDb } from './_helpers';

test('工价误填导致提成超过上限时，师傅看到原因且任务仍待完成，工价更正后可以登记', async ({ page }) => {
  test.setTimeout(240_000);
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  const { workerId, jobId } = prepareAssignedProduction<{ workerId: string; jobId: string }>(`
    const worker = await facts.newWorker('工价误填师傅', { amount: '9999999999.9999', smallOrderAmount: null, setupAmount: null });
    const { jobs: [job] } = await facts.releasedOrder([worker], '2026-11-18');
    return { workerId: worker.id, jobId: job.id };`);
  await withDb(db => db.query('UPDATE "User" SET password=(SELECT password FROM "User" WHERE username=$2) WHERE id=$1', [workerId, E2E_USERS.workerHandPress.username]));
  const saved = () => withDb(async db => (await db.query<{ status: string; completed: string | null; wages: string[] | null }>(`
    SELECT status::text, "completedQty"::int::text AS completed, (SELECT array_agg(amount::text) FROM "ProductionWage" WHERE "jobId"=$1) AS wages FROM "ProductionJob" WHERE id=$1`, [jobId])).rows[0]);

  // 夹具账号的用户名与编号相同。
  await login(page, { from: '/worker/tasks', username: workerId, password: E2E_PASSWORD });
  const tasks = page.getByRole('region', { name: '已安排的生产' });
  await tasks.getByRole('button', { name: '完成生产', exact: true }).click();
  await tasks.getByRole('button', { name: '确认完成 1000 个', exact: true }).click();
  // 开发服务首次登记时要编译，提示出现得较慢。
  await expect(tasks.getByText('计件金额超过可保存上限，本次没有登记。请核对件数；件数无误时，请管理员更正工价后重新登记', { exact: true })).toBeVisible({ timeout: 30_000 });
  expect(await saved()).toEqual({ status: 'PENDING', completed: null, wages: null });

  prepareAssignedProduction(`
    const { createPersonalPieceworkDraft, publishPersonalPieceworkDraft, savePersonalPieceworkDraft } = require('./lib/salary/personal-piecework-admin.ts');
    const workerId = '${workerId}';
    const draft = await createPersonalPieceworkDraft(workerId, facts.admin);
    const corrected = await savePersonalPieceworkDraft({ workerId, version: draft.version, updatedAt: draft.updatedAt, effectiveFrom: '', useUnifiedRates: false, publishNote: '更正误填的工价',
      partial: '0.007', partialSmall: '12', partialSetup: '5', full: '', bag: '', box: '' }, facts.admin);
    await publishPersonalPieceworkDraft({ workerId, version: corrected.version, updatedAt: corrected.updatedAt }, facts.admin);
    return {};`);
  await tasks.getByRole('button', { name: '确认完成 1000 个', exact: true }).click();
  await expect(page.getByText('已登记完成', { exact: true })).toBeVisible();
  expect(await saved()).toEqual({ status: 'COMPLETED', completed: '1000', wages: ['12.00'] });
  expect(errors).toEqual([]);
});

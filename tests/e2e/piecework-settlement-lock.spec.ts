import { randomUUID } from 'node:crypto';
import AxeBuilder from '@axe-core/playwright';
import { expect, test } from '@playwright/test';
import { prepareAssignedProduction } from './_assigned-production';
import { login, withDb } from './_helpers';

const settlementsOf = (workerIds: string[]) => withDb(async (db) => (await db.query<{ worker: string; payable: string }>(
  'SELECT "reporterId" AS worker, "payableAmount"::text AS payable FROM "PieceworkSettlement" WHERE "reporterId" = ANY($1::text[]) ORDER BY "payableAmount"', [workerIds])).rows);

test('确认框打开后工资或考勤有变化时不锁定，核对最新金额后才能锁定', async ({ page }) => {
  test.setTimeout(240_000);
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const day = '2026-11-25';
  const row = prepareAssignedProduction<{ workerId: string; jobId: string }>(`
    const worker = await facts.newWorker('核对金额师傅');
    await facts.attendance(worker.id, '${day}');
    const { jobs: [job] } = await facts.releasedOrder([worker], '${day}');
    await db.productionJob.update({ where: { id: job.id }, data: { manualPricing: true } });
    return { workerId: worker.id, jobId: job.id };`);
  await login(page, { from: `/owner/salary/piecework?date=${day}` });
  const candidate = page.locator('tr').filter({ hasText: row.workerId });
  const dialog = page.getByRole('alertdialog');
  const confirm = dialog.getByRole('button', { name: '锁定结算', exact: true });
  await candidate.getByRole('button', { name: '锁定结算', exact: true }).click();
  await expect(dialog).toContainText('100.00');

  // 另一位管理员补登记前日生产，并核定提成 285 元。
  prepareAssignedProduction(`
    const { allocateProductionWages } = require('./lib/salary/production-wages.ts');
    await facts.register('${row.jobId}', 'BACKFILL', '${day}');
    const wage = await db.productionWage.findFirstOrThrow({ where: { jobId: '${row.jobId}' } });
    await allocateProductionWages({ jobId: '${row.jobId}', requestKey: 'e2e-preview-' + wage.id, reason: '核对本次提成', allocations: [{ workerId: '${row.workerId}', amount: '285', expectedRevision: wage.revision }] }, facts.admin);
    return {};`);
  await confirm.click();
  const notice = candidate.locator('[data-slot="action-notice"]');
  await expect(notice).toContainText('请核对页面上的最新金额后重新锁定');
  expect(await settlementsOf([row.workerId])).toEqual([]);
  await expect(candidate).toContainText('285.00');

  // 只改考勤、应发金额不变时，同样需要重新核对。
  await candidate.getByRole('button', { name: '锁定结算', exact: true }).click();
  await expect(dialog).toContainText('285.00');
  await withDb((db) => db.query('UPDATE "Attendance" SET "workUnits" = 1, "normalHours" = 8 WHERE "workerId" = $1', [row.workerId]));
  const answered = page.waitForResponse((response) => response.request().method() === 'POST' && response.url().includes('/owner/salary/piecework'));
  await confirm.click();
  await (await answered).finished();
  await expect(dialog).toHaveCount(0);
  await expect(notice).toContainText('请核对页面上的最新金额后重新锁定');
  expect(await settlementsOf([row.workerId])).toEqual([]);

  await candidate.getByRole('button', { name: '锁定结算', exact: true }).click();
  await expect(dialog).toContainText('285.00');
  await confirm.click();
  await expect(page.getByText('计件结算已锁定')).toBeVisible();
  expect(await settlementsOf([row.workerId])).toEqual([{ worker: row.workerId, payable: '285.00' }]);
  expect(errors).toEqual([]);
});

test('批量锁定部分成功时列出已锁定和未锁定的师傅，并更新列表', async ({ page }) => {
  test.setTimeout(180_000);
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const day = '2026-11-24';
  const suffix = randomUUID().slice(0, 8);
  const names = { ready: `出勤师傅${suffix}`, pending: `待补价师傅${suffix}` };
  const row = prepareAssignedProduction<{ ready: string; pending: string }>(`
    const ready = await facts.newWorker('${names.ready}');
    await facts.attendance(ready.id, '${day}');
    const pending = await facts.newWorker('${names.pending}');
    const { jobs: [job] } = await facts.releasedOrder([pending], '${day}');
    await db.productionJob.update({ where: { id: job.id }, data: { manualPricing: true } });
    await facts.register(job.id, 'BACKFILL', '${day}');
    return { ready: ready.id, pending: pending.id };`);
  await login(page, { from: `/owner/salary/piecework?date=${day}` });
  const candidates = page.getByRole('region', { name: '待锁定报工明细' });
  await expect(candidates).toContainText(names.ready);
  await page.getByRole('button', { name: /^锁定当日全部/ }).click();
  await page.getByRole('alertdialog').getByRole('button', { name: '确认批量锁定', exact: true }).click();

  const notice = page.locator('[data-slot="action-notice"]').filter({ hasText: names.pending });
  await expect(notice).toContainText('部分师傅未锁定');
  await expect(notice).toContainText(`本次已锁定 1 人：${names.ready}`);
  await expect(notice).toContainText(`${names.pending}：存在待补录提成，请先在工单详情补录`);
  await expect(candidates).not.toContainText(names.ready);
  await expect(candidates).toContainText(names.pending);
  await expect(page.getByRole('region', { name: '已锁定计件结算' })).toContainText(names.ready);
  expect(await settlementsOf([row.ready, row.pending])).toEqual([{ worker: row.ready, payable: '100.00' }]);
  expect((await new AxeBuilder({ page }).include('main').analyze()).violations).toEqual([]);

  // 没有新锁定的师傅时，仍给出原因，不显示为部分成功。
  await page.getByRole('button', { name: /^锁定当日全部/ }).click();
  await page.getByRole('alertdialog').getByRole('button', { name: '确认批量锁定', exact: true }).click();
  await expect(notice).toContainText('批量锁定失败');
  await expect(notice).not.toContainText(names.ready);
  expect(errors).toEqual([]);
});

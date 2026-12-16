import { randomUUID } from 'node:crypto';
import AxeBuilder from '@axe-core/playwright';
import { expect, test } from '@playwright/test';
import { prepareAssignedProduction } from './_assigned-production';
import { login, withDb } from './_helpers';

const settlementsOf = (workerIds: string[]) => withDb(async (db) => (await db.query<{ worker: string; payable: string }>(
  'SELECT "reporterId" AS worker, "payableAmount"::text AS payable FROM "PieceworkSettlement" WHERE "reporterId" = ANY($1::text[]) ORDER BY "payableAmount"', [workerIds])).rows);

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

import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { prepareAssignedProduction } from './_assigned-production';
import { login, withDb } from './_helpers';
import { expectReadableAcrossThemes } from './_viewport-themes';

test('批量锁定只计新结算的师傅，已锁定后待补发的师傅另行提示', async ({ page, context }) => {
  test.setTimeout(240_000);
  const errors: string[] = [];
  const day = '2026-11-23';
  const suffix = randomUUID().slice(0, 8);
  const names = { ready: `待锁定师傅${suffix}`, owed: `待补发师傅${suffix}` };
  const row = prepareAssignedProduction<{ ready: string; owed: string }>(`
    const owed = await facts.newWorker('${names.owed}');
    await facts.attendance(owed.id, '${day}');
    await lockDay(owed.id, '${day}');
    const { jobs: [job] } = await facts.releasedOrder([owed], '${day}');
    await facts.register(job.id, 'BACKFILL', '${day}', { confirmedSettledDay: true });
    const ready = await facts.newWorker('${names.ready}');
    await facts.attendance(ready.id, '${day}');
    return { ready: ready.id, owed: owed.id };`);
  const settlements = () => withDb(async (db) => (await db.query<{ worker: string; payable: string }>(
    'SELECT "reporterId" AS worker, "payableAmount"::text AS payable FROM "PieceworkSettlement" WHERE "reporterId" = ANY($1::text[]) ORDER BY "lockedAt"', [[row.ready, row.owed]])).rows);
  const url = `/owner/salary/piecework?date=${day}`;

  await login(page, { from: url });
  // 另一位管理员更早打开的页面，锁定后内容已经过时。
  const stale = await context.newPage();
  for (const target of [page, stale]) {
    target.on('pageerror', (error) => errors.push(error.message));
    await target.goto(url);
    await expect(target.getByRole('button', { name: '锁定当日全部（1 人）', exact: true })).toBeEnabled();
  }
  await expect(page.locator('[data-slot="dashboard-kpi"]').filter({ hasText: '待结算师傅' })).toContainText(/1 人.*另有 \d+ 人已锁定，仍有待办/);
  const owedRow = page.getByRole('region', { name: '待锁定报工明细' }).getByRole('row').filter({ hasText: row.owed });
  await expect(owedRow).toContainText('当日工资已锁定');
  await expect(owedRow.getByRole('link', { name: /工资待补发/ })).toBeVisible();

  const lockAll = async (target: typeof page) => {
    await target.getByRole('button', { name: '锁定当日全部（1 人）', exact: true }).click();
    await expect(target.getByRole('alertdialog')).toContainText('结算 1 人的当日报工');
    await target.getByRole('alertdialog').getByRole('button', { name: '确认批量锁定', exact: true }).click();
  };
  await lockAll(page);
  const receipt = (target: typeof page) => target.locator('[data-slot="receipt-notice"]');
  await expect(receipt(page)).toContainText(/本次新锁定 1 人。另有 \d+ 人当日工资已锁定，仍有待补发或待核定的生产/);
  const saved = [{ worker: row.owed, payable: '100.00' }, { worker: row.ready, payable: '100.00' }];
  expect(await settlements()).toEqual(saved);
  await expect(page.getByRole('button', { name: '锁定当日全部（0 人）', exact: true })).toBeDisabled();
  await expect(owedRow.getByRole('link', { name: /工资待补发/ })).toBeVisible();
  await expectReadableAcrossThemes(page, 'main', 'settlement-batch');

  await lockAll(stale);
  await expect(receipt(stale)).toContainText('本次没有新锁定的师傅');
  await expect(receipt(stale)).toContainText(/另有 \d+ 人当日工资已锁定，仍有待补发或待核定的生产/);
  expect(await settlements()).toEqual(saved);
  expect(errors).toEqual([]);
});

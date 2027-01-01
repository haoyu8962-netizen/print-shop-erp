import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { expect, test, type Page } from '@playwright/test';
import { readWorkbookSheets } from '../durable/_xlsx';
import { prepareAssignedProduction } from './_assigned-production';
import { login, withDb } from './_helpers';

async function downloadSheets(page: Page, linkName: string) {
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    page.getByRole('link', { name: linkName }).click(),
  ]);
  return readWorkbookSheets(await readFile(await download.path()));
}

test('历史日薪选仅未发后，导出只包含未发工资', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const day = '2024-06-09';
  const token = randomUUID().slice(0, 8);
  const paidName = `已发师傅${token}`;
  const unpaidName = `未发师傅${token}`;
  await withDb(async (db) => {
    for (const [name, isPaid] of [[paidName, true], [unpaidName, false]] as const) {
      const id = `e2e-daily-${token}-${isPaid ? 'paid' : 'unpaid'}`;
      await db.query(
        `INSERT INTO "User" (id, username, password, role, "workerType", "machineType", "displayName", "isActive", "createdAt", "updatedAt")
         VALUES ($1, $2, 'not-a-login-hash', 'WORKER', 'MACHINE', 'HAND_PRESS', $3, TRUE, now() AT TIME ZONE 'UTC', now() AT TIME ZONE 'UTC')`,
        [id, id, name],
      );
      await db.query(
        `INSERT INTO "DailyWorkerSalary" (id, "workerId", date, "machineType", "baseSalary", "totalPieceworkAmount", "actualSalary", "salaryRuleSnapshot", "isPaid", "paidAt", "createdAt")
         VALUES ($1, $2, $3::date, 'HAND_PRESS', 200, 0, 200, '{}'::jsonb, $4::boolean, CASE WHEN $4::boolean THEN now() AT TIME ZONE 'UTC' END, now() AT TIME ZONE 'UTC')`,
        [id, id, day, isPaid],
      );
    }
  });

  await login(page, { from: `/owner/salary/daily?date=${day}` });
  await page.getByRole('combobox', { name: '历史发放状态' }).selectOption('unpaid');
  await page.getByRole('button', { name: '筛选', exact: true }).click();
  await expect(page).toHaveURL(/paid=unpaid/);
  const table = page.getByRole('region', { name: '历史日薪记录' });
  await expect(table.getByText(unpaidName)).toBeVisible();
  await expect(table.getByText(paidName)).toHaveCount(0);

  const sheets = await downloadSheets(page, '导出历史记录');
  const summary = sheets['工资汇总']!;
  expect(summary.filter((row) => row['师傅']?.endsWith(token)).map((row) => row['师傅'])).toEqual([unpaidName]);
  expect(summary.every((row) => row['发放状态'] === '未发')).toBe(true);

  // 选“全部”时仍导出两种状态。
  const all = await page.request.get(`/api/salary/piecework/export?date=${day}`);
  expect(all.status()).toBe(200);
  const allNames = readWorkbookSheets(await all.body())['工资汇总']!
    .filter((row) => row['师傅']?.endsWith(token)).map((row) => row['师傅']).sort();
  expect(allNames).toEqual([paidName, unpaidName].sort());
  const invalid = await page.request.get(`/api/salary/piecework/export?date=${day}&paid=other`);
  expect(invalid.status()).toBe(400);
  expect(errors).toEqual([]);
});

test('历史日薪最多导出 366 天，计件结算最多导出 31 天，首尾都计入', async ({ page }) => {
  await login(page, { from: '/owner/salary/daily' });
  for (const [path, days, last, over] of [
    ['/api/salary/piecework/export', 366, '2024-12-31', '2025-01-01'],
    ['/api/salary/piecework-settlements/export', 31, '2024-01-31', '2024-02-01'],
  ] as const) {
    const longest = await page.request.get(`${path}?from=2024-01-01&to=${last}`);
    expect(longest.status()).toBe(200);
    const tooLong = await page.request.get(`${path}?from=2024-01-01&to=${over}`);
    expect(tooLong.status()).toBe(400);
    expect(await tooLong.json()).toEqual({ error: `单次最多导出 ${days} 天` });
  }
});

test('计件结算筛选已锁定未发后，导出不包含已发放的结算', async ({ page }) => {
  test.setTimeout(240_000);
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const day = '2026-10-21';
  const token = randomUUID().slice(0, 8);
  type Row = { name: string; settlementId: string };
  const [paid, locked] = prepareAssignedProduction<[Row, Row]>(`
    const result = [];
    for (const name of ['已发放${token}', '未发放${token}']) {
      const worker = await facts.newWorker(name);
      const { jobs: [job] } = await facts.releasedOrder([worker], '${day}');
      await facts.register(job.id, 'BACKFILL', '${day}');
      result.push({ name, settlementId: (await lockDay(worker.id, '${day}')).id });
    }
    return result;`);
  await withDb((db) => db.query(
    `UPDATE "PieceworkSettlement" SET status = 'PAID', "paidAt" = now() WHERE id = $1`,
    [paid.settlementId],
  ));

  await login(page, { from: `/owner/salary/piecework?date=${day}` });
  await page.getByRole('combobox', { name: '状态' }).selectOption('LOCKED');
  await page.getByRole('button', { name: '筛选', exact: true }).click();
  await expect(page).toHaveURL(/status=LOCKED/);
  const table = page.getByRole('region', { name: '已锁定计件结算' });
  await expect(table.getByText(locked.name)).toBeVisible();
  await expect(table.getByText(paid.name)).toHaveCount(0);

  const summary = Object.values(await downloadSheets(page, '导出计件结算'))[0]!;
  expect(summary.filter((row) => row['报工人']?.endsWith(token)).map((row) => row['报工人'])).toEqual([locked.name]);
  expect(summary.every((row) => row['状态'] === '已锁定')).toBe(true);

  // 选“全部”时仍导出两种状态。
  const all = await page.request.get(`/api/salary/piecework-settlements/export?from=${day}&to=${day}`);
  expect(all.status()).toBe(200);
  const allNames = Object.values(readWorkbookSheets(await all.body()))[0]!
    .filter((row) => row['报工人']?.endsWith(token)).map((row) => row['报工人']).sort();
  expect(allNames).toEqual([paid.name, locked.name].sort());
  const invalid = await page.request.get(`/api/salary/piecework-settlements/export?from=${day}&to=${day}&status=DRAFT`);
  expect(invalid.status()).toBe(400);
  expect(errors).toEqual([]);
});

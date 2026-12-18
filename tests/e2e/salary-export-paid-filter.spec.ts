import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { expect, test, type Page } from '@playwright/test';
import { readWorkbookSheets } from '../durable/_xlsx';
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

test('历史日薪与计件结算区间导出包含首尾最多 366 天', async ({ page }) => {
  await login(page, { from: '/owner/salary/daily' });
  for (const path of ['/api/salary/piecework/export', '/api/salary/piecework-settlements/export']) {
    const longest = await page.request.get(`${path}?from=2024-01-01&to=2024-12-31`);
    expect(longest.status()).toBe(200);
    const tooLong = await page.request.get(`${path}?from=2024-01-01&to=2025-01-01`);
    expect(tooLong.status()).toBe(400);
    expect(await tooLong.json()).toEqual({ error: '单次最多导出 366 天' });
  }
});

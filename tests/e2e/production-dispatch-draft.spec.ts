import { expect, test } from '@playwright/test';
import { prepareAssignedProduction } from './_assigned-production';
import { login, withDb } from './_helpers';

test('恢复排单草稿会还原留空的任务，停用的师傅需重新选择，临时人选不会被派工', async ({ page }) => {
  test.setTimeout(150_000);
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  const data = prepareAssignedProduction<{ first: string; second: string; planned: string; temporary: string; replacement: string }>(`
    const workers = [];
    for (const name of ['草稿师傅', '临时师傅', '接替师傅']) workers.push(await facts.newWorker(name));
    const first = await facts.confirmedOrder([['亚金']]);
    const second = await facts.confirmedOrder([['亚金']]);
    return { first: first.id, second: second.id, planned: workers[0].id, temporary: workers[1].id, replacement: workers[2].id };
  `);
  const owners = () => withDb(async db => Object.fromEntries((await db.query<{ orderId: string; workerId: string }>(
    'SELECT "orderId", "workerId" FROM "ProductionJob" WHERE "orderId" = ANY($1::text[])', [[data.first, data.second]])).rows.map(row => [row.orderId, row.workerId])));

  await login(page, { from: `/orders/production?ids=${data.first},${data.second}` });
  const choices = page.getByRole('combobox', { name: '局部烫金 · 1000 个' });
  await expect(choices).toHaveCount(2);
  await choices.nth(0).selectOption(data.planned);
  await page.getByRole('button', { name: '保存草稿' }).click();
  await expect(page.getByRole('status')).toContainText('草稿已保存到本机');

  await choices.nth(1).selectOption(data.temporary);
  await page.getByRole('button', { name: '恢复草稿' }).click();
  await expect(page.getByRole('status').filter({ hasText: '已恢复草稿' })).toBeVisible();
  await expect(choices.nth(0)).toHaveValue(data.planned);
  await expect(choices.nth(1)).toHaveValue('');
  await expect(page.getByRole('button', { name: '核对排单' })).toBeDisabled();
  expect(await owners()).toEqual({});

  await withDb(db => db.query('UPDATE "User" SET "isActive"=false WHERE id=$1', [data.planned]));
  await page.reload();
  await choices.nth(0).selectOption(data.temporary);
  await page.getByRole('button', { name: '恢复草稿' }).click();
  await expect(page.getByRole('status').filter({ hasText: '有 1 项任务原来选择的师傅已不能安排，请重新选择' })).toBeVisible();
  await expect(choices.nth(0)).toHaveValue('');
  await expect(page.getByRole('button', { name: '核对排单' })).toBeDisabled();

  for (const choice of await choices.all()) await choice.selectOption(data.replacement);
  await page.getByRole('button', { name: '核对排单' }).click();
  await page.getByRole('button', { name: '发布排单', exact: true }).click();
  await expect(page.getByRole('status')).toContainText('已安排 2 张工单');
  expect(await owners()).toEqual({ [data.first]: data.replacement, [data.second]: data.replacement });
  expect(errors).toEqual([]);
});

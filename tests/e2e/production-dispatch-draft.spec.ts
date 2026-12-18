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

test('本机存储不能写入时，保存草稿提示原因，发布后仍显示排单结果', async ({ page }) => {
  test.setTimeout(150_000);
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  const data = prepareAssignedProduction<{ order: string; worker: string }>(`
    const worker = await facts.newWorker('本机存储师傅');
    const order = await facts.confirmedOrder([['亚金']]);
    return { order: order.id, worker: worker.id };
  `);
  // 只让排单草稿的写入和删除失败，模拟浏览器禁用或占满本机存储。
  await page.addInitScript(() => {
    const blocked = (key: string) => key.startsWith('production-dispatch:');
    const setItem = Storage.prototype.setItem;
    const removeItem = Storage.prototype.removeItem;
    Storage.prototype.setItem = function (key: string, value: string) {
      if (blocked(key)) throw new DOMException('本机存储已满', 'QuotaExceededError');
      return setItem.call(this, key, value);
    };
    Storage.prototype.removeItem = function (key: string) {
      if (blocked(key)) throw new DOMException('本机存储不可用', 'SecurityError');
      return removeItem.call(this, key);
    };
  });

  await login(page, { from: `/orders/production?ids=${data.order}` });
  const choice = page.getByRole('combobox', { name: '局部烫金 · 1000 个' });
  await choice.selectOption(data.worker);
  await page.getByRole('button', { name: '保存草稿' }).click();
  // 保存失败的提示与发布结果分别核对，一次运行能看到两处问题。
  await expect.soft(page.getByRole('status').filter({ hasText: '草稿没有保存' })).toBeVisible();
  await expect(page.getByText('草稿已保存到本机')).toHaveCount(0);
  await expect(choice).toHaveValue(data.worker);

  await page.getByRole('button', { name: '核对排单' }).click();
  await page.getByRole('button', { name: '发布排单', exact: true }).click();
  const result = page.getByRole('region', { name: '排单结果' });
  await expect(result.getByRole('status').filter({ hasText: '已安排 1 张工单' })).toBeVisible();
  await expect(result.getByText('本机草稿没有清除')).toBeVisible();
  await expect(result.getByRole('link', { name: /查看排单结果/ })).toHaveAttribute('href', `/orders/${data.order}#detail-production-records`);
  const owners = await withDb(db => db.query<{ workerId: string }>('SELECT "workerId" FROM "ProductionJob" WHERE "orderId"=$1', [data.order]));
  expect(owners.rows.map(row => row.workerId)).toEqual([data.worker]);
  expect(errors).toEqual([]);
});

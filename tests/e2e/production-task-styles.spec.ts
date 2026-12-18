import { expect, test } from '@playwright/test';
import { prepareAssignedProduction } from './_assigned-production';
import { E2E_PASSWORD, E2E_USERS, login, withDb } from './_helpers';

test('同一工单件数相同的两项局部烫金，排单和登记前都能看到图号、款名和过版次数', async ({ page, browser }, info) => {
  test.setTimeout(180_000);
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  const { orderId, workerId } = prepareAssignedProduction<{ orderId: string; workerId: string }>(`
    const worker = await facts.newWorker('两项任务师傅');
    const order = await facts.confirmedOrder([['亚金'], ['亚金', '红金']]);
    return { orderId: order.id, workerId: worker.id };
  `);
  await withDb(db => db.query('UPDATE "User" SET password=(SELECT password FROM "User" WHERE username=$2) WHERE id=$1', [workerId, E2E_USERS.workerHandPress.username]));
  const username = await withDb(async db => (await db.query<{ username: string }>('SELECT username FROM "User" WHERE id=$1', [workerId])).rows[0].username);

  await login(page, { from: `/orders/production?ids=${orderId}` });
  const choices = page.getByRole('combobox', { name: '局部烫金 · 1000 个' });
  await expect(choices).toHaveCount(2);
  const descriptions = await choices.evaluateAll(nodes => nodes.map(node => (node.getAttribute('aria-describedby') ?? '').split(' ').filter(Boolean).map(id => document.getElementById(id)?.textContent).join('')));
  expect([...descriptions].sort()).toEqual(['图 1 · 验收款1 · 计划 1000 个 · 过版 1 次', '图 2 · 验收款2 · 计划 1000 个 · 过版 2 次']);
  for (const choice of await choices.all()) await choice.selectOption(workerId);
  await page.getByRole('button', { name: '核对排单' }).click();
  await expect(page.getByText('图 2 · 验收款2 · 计划 1000 个 · 过版 2 次', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: '发布排单', exact: true }).click();
  await expect(page.getByRole('status')).toContainText('已安排 1 张工单');

  const context = await browser.newContext({ ...info.project.use, baseURL: info.project.use.baseURL });
  try {
    const workerPage = await context.newPage();
    workerPage.on('pageerror', error => errors.push(error.message));
    await login(workerPage, { from: '/worker/tasks', username, password: E2E_PASSWORD });
    const tasks = workerPage.getByRole('region', { name: '已安排的生产' }).getByRole('listitem').filter({ has: workerPage.getByRole('button', { name: '完成生产', exact: true }) });
    await expect(tasks).toHaveCount(2);
    await expect(tasks.filter({ hasText: '图 1 · 验收款1 · 计划 1000 个 · 过版 1 次' })).toHaveCount(1);
    const second = tasks.filter({ hasText: '图 2 · 验收款2 · 计划 1000 个 · 过版 2 次' });
    await expect(second).toHaveCount(1);

    await second.getByRole('link').click();
    await expect(workerPage).toHaveURL(/\/worker\/tasks\/[^/]+$/);
    await expect(workerPage.getByRole('button', { name: '完成生产', exact: true })).toBeVisible();
    await expect(workerPage.getByText('图 2 · 验收款2 · 计划 1000 个 · 过版 2 次', { exact: true })).toBeVisible();
    await expect(workerPage.getByText('验收款1')).toHaveCount(0);
    await workerPage.getByRole('button', { name: '完成生产', exact: true }).click();
    await workerPage.getByRole('button', { name: '确认完成 1000 个', exact: true }).click();
    await expect(workerPage.getByText('已登记完成', { exact: true })).toBeVisible();
  } finally {
    await context.close();
  }
  const jobs = await withDb(async db => (await db.query<{ name: string; status: string }>(`SELECT snapshot->'items'->0->>'name' AS name, status::text FROM "ProductionJob" WHERE "orderId"=$1 ORDER BY 1`, [orderId])).rows);
  expect(jobs).toEqual([{ name: '验收款1', status: 'PENDING' }, { name: '验收款2', status: 'COMPLETED' }]);

  await page.goto(`/orders/${orderId}#detail-production-records`);
  const panel = page.getByRole('region', { name: '生产安排与提成' });
  await expect(panel.getByText('图 1 · 验收款1 · 计划 1000 个 · 过版 1 次', { exact: true })).toBeVisible();
  expect(errors).toEqual([]);
});

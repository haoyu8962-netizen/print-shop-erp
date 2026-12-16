import { expect, test, type Page } from '@playwright/test';
import { seedProductionDispatchFixture } from '../visual/production-dispatch-fixture';
import { detachedActionHeaders } from './_action-replay';
import { login, withDb } from './_helpers';

async function selectOrder(page: Page, orderId: string) {
  await page.goto(`/orders?queue=all&q=${orderId}`);
  await page.getByRole('checkbox', { name: new RegExp(`选择工单 .*${orderId}`) }).check();
}

async function confirmBatch(page: Page) {
  await page.getByRole('region', { name: '工单批量操作' }).getByRole('button', { name: /批量完成生产/ }).click();
  await page.getByRole('alertdialog').getByRole('button', { name: '确认完成生产' }).click();
}

test('误登记更正后，延迟重试和更正前打开的列表都不能再次登记计薪', async ({ page, context }) => {
  test.setTimeout(180_000);
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  const fixture = await seedProductionDispatchFixture();
  const facts = () => withDb(async db => ({
    entries: (await db.query<{ amount: string }>(`SELECT entry.amount::text FROM "ProductionWageEntry" entry JOIN "ProductionWage" wage ON wage.id = entry."wageId" JOIN "ProductionJob" job ON job.id = wage."jobId"
      WHERE job."orderId" = $1 ORDER BY entry."createdAt", entry.id`, [fixture.id])).rows.map(row => Number(row.amount)),
    ...(await db.query<{ job: string; order: string }>(`SELECT job.status AS job, "Order".status AS order FROM "ProductionJob" job JOIN "Order" ON "Order".id = job."orderId" WHERE job."orderId" = $1`, [fixture.id])).rows[0],
  }));
  await login(page, { from: `/orders/production?ids=${fixture.id}` });
  await page.getByRole('combobox', { name: '局部烫金 · 1000 个' }).selectOption(fixture.workerId);
  await page.getByRole('button', { name: '核对排单' }).click();
  await page.getByRole('button', { name: '发布排单', exact: true }).click();
  await expect(page.getByRole('status')).toContainText('已安排 1 张工单');
  const jobId = await withDb(async db => (await db.query<{ id: string }>('SELECT id FROM "ProductionJob" WHERE "orderId"=$1', [fixture.id])).rows[0].id);

  const stalePage = await context.newPage();
  stalePage.on('pageerror', error => errors.push(error.message));
  await selectOrder(stalePage, fixture.id);

  await selectOrder(page, fixture.id);
  const requestPromise = page.waitForRequest(request => request.method() === 'POST' && Boolean(request.headers()['next-action']) && Boolean(request.postData()?.includes('COMPLETE_PRODUCTION')));
  await confirmBatch(page);
  const request = await requestPromise;
  await expect(page.getByText('已按计划数量登记生产完成').first()).toBeVisible();
  const registered = await facts();
  expect(registered).toMatchObject({ job: 'COMPLETED', order: 'PACKING' });
  expect(registered.entries).toHaveLength(1);
  const amount = registered.entries[0];
  expect(amount).toBeGreaterThan(0);

  // 回执丢失后立即重试同一请求：仍是成功，不再写入。
  const retry = await page.request.fetch(request, { headers: detachedActionHeaders(request) });
  expect(retry.status()).toBe(200);
  expect.soft((await retry.text()).includes('"successCount":1'), '重试返回原登记结果').toBe(true);
  expect((await facts()).entries).toEqual([amount]);

  await page.goto(`/orders/${fixture.id}#production-job-${jobId}`);
  await page.locator(`[id="production-job-${jobId}"]`).getByRole('button', { name: '更正误登记', exact: true }).click();
  const dialog = page.getByRole('alertdialog');
  await dialog.getByLabel('误登记原因').fill('整单没有实际生产');
  await dialog.getByRole('button', { name: '更正误登记', exact: true }).click();
  const corrected = { entries: [amount, -amount], job: 'PENDING', order: 'RELEASED' };
  await expect.poll(facts).toEqual(corrected);

  const late = await page.request.fetch(request, { headers: detachedActionHeaders(request) });
  expect(late.status()).toBe(200);
  await late.dispose();
  expect(await facts()).toEqual(corrected);

  await confirmBatch(stalePage);
  await expect(stalePage.getByText('生产登记已变化，请打开工单核对是否实际生产，再重新选择').first()).toBeVisible();
  expect(await facts()).toEqual(corrected);

  // 重新打开列表核对后，确有生产时仍可登记。
  await selectOrder(stalePage, fixture.id);
  await confirmBatch(stalePage);
  await expect.poll(facts).toEqual({ entries: [amount, -amount, amount], job: 'COMPLETED', order: 'PACKING' });
  expect(errors).toEqual([]);
});

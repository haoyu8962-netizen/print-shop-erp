import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { saveSampleDraftFromPage } from './_order-draft';
import { E2E_PASSWORD, E2E_USERS, expectNoNextErrorOverlay, login, withDb } from './_helpers';

test('管理员打开寄样草稿的详情页和编辑页都不要求补录生产资料，修改备注后正常保存', async ({ page, browser }) => {
  test.setTimeout(180_000);
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await login(page, { username: E2E_USERS.sales.username, password: E2E_PASSWORD, from: '/orders/new' });
  const id = await saveSampleDraftFromPage(page, '寄样品', `寄样编辑 ${randomUUID().slice(0, 8)}`);
  const saved = () => withDb(async (db) => (await db.query<{ status: string; remark: string | null; craft: string | null; groups: number }>(
    `SELECT o.status::text, o.remark, i.craft::text,
       (SELECT count(*)::int FROM "OrderPackagingGroup" g WHERE g."orderId"=o.id) AS groups
     FROM "Order" o JOIN "OrderItem" i ON i."orderId"=o.id WHERE o.id=$1`, [id])).rows);
  const before = await saved();
  expect(before).toMatchObject([{ status: 'DRAFT', groups: 0 }]);

  const context = await browser.newContext({ baseURL: test.info().project.use.baseURL });
  try {
    const admin = await context.newPage();
    admin.on('pageerror', (error) => errors.push(error.message));
    await login(admin, { username: E2E_USERS.owner.username, password: E2E_PASSWORD, from: `/orders/${id}` });
    await expect(admin.getByTestId('admin-order-detail')).toBeVisible();
    await expect(admin.getByRole('heading', { name: '补录生产资料', exact: true })).toHaveCount(0);

    await admin.goto(`/orders/${id}/edit`);
    await expect(admin.getByRole('heading', { name: '编辑工单', exact: true })).toBeVisible();
    await expect(admin.getByRole('heading', { name: '补录生产资料', exact: true })).toHaveCount(0);
    await admin.getByRole('textbox', { name: '工单备注', exact: true }).fill('随样附色卡');
    await admin.getByRole('button', { name: '保存修改…', exact: true }).click();
    const dialog = admin.getByRole('alertdialog', { name: '保存工单修改', exact: true });
    await expect(dialog).toContainText('随样附色卡', { timeout: 30_000 });
    await dialog.getByRole('button', { name: '保存修改', exact: true }).click();
    await expect(admin).toHaveURL(`/orders/${id}`, { timeout: 30_000 });
    expect(await saved()).toEqual([{ ...before[0], remark: '随样附色卡' }]);
    await expectNoNextErrorOverlay(admin);
  } finally { await context.close(); }
  expect(errors).toEqual([]);
});

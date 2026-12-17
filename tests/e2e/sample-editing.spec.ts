import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { addDesignToOrder, saveSampleDraftFromPage } from './_order-draft';
import { E2E_PASSWORD, E2E_USERS, expectNoNextErrorOverlay, login, withDb } from './_helpers';
import { expectReadableAcrossThemes } from './_viewport-themes';

const orderFacts = (id: string) => withDb(async (db) => (await db.query<{
  status: string; due: string | null; total: string; name: string; quantity: number;
}>(`SELECT o.status::text, to_char(o."promisedDate",'YYYY-MM-DD') AS due, o."totalAmount"::text AS total, i.name, i.quantity
    FROM "Order" o JOIN "OrderItem" i ON i."orderId"=o.id WHERE o.id=$1`, [id])).rows[0]!);

const changeRequests = (id: string) => withDb(async (db) => (await db.query<{ kind: string; status: string }>(
  'SELECT "modifyKind"::text AS kind, status::text FROM "OrderChangeRequest" WHERE "orderId"=$1 ORDER BY "createdAt"', [id])).rows);

for (const [purpose, submitted] of [['寄样品', 'PACKING'], ['打样', 'PENDING_FACTORY']] as const) {
  test(`${purpose}工单不提供改款入口，管理员和销售仍可修改交期`, async ({ page, browser }) => {
    test.setTimeout(240_000);
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await login(page, { username: E2E_USERS.sales.username, password: E2E_PASSWORD, from: '/orders/new' });
    const id = await saveSampleDraftFromPage(page, purpose, `${purpose}改款 ${randomUUID().slice(0, 8)}`);
    const before = await orderFacts(id);

    // 管理员编辑草稿：款式只能查看，交期可以保存。
    const context = await browser.newContext({ baseURL: test.info().project.use.baseURL });
    try {
      const admin = await context.newPage();
      admin.on('pageerror', (error) => errors.push(error.message));
      await login(admin, { username: E2E_USERS.owner.username, password: E2E_PASSWORD, from: `/orders/${id}/edit` });
      const items = admin.locator('#edit-items');
      await expect(admin.getByLabel('承诺交期', { exact: true })).toBeEnabled();
      await expect(items.getByRole('textbox', { name: '第 1 款名称', exact: true })).toBeDisabled();
      await expect(items.getByText('寄样品和打样的款式不能在这里修改。', { exact: false })).toBeVisible();
      await expect(items.getByRole('link', { name: '新建工单', exact: true })).toHaveAttribute('href', '/orders/new');
      for (const name of ['数量（个）', '包装（个/包）']) await expect(items.getByRole('spinbutton', { name, exact: true })).toBeDisabled();
      await expect(items.getByLabel('规格', { exact: true })).toBeDisabled();
      await expect(items.getByText(/仅可修改名称|分袋记录缺失|增加款式需要/)).toHaveCount(0);
      await expectReadableAcrossThemes(admin, '#edit-items', 'sample-items');
      await admin.getByLabel('承诺交期', { exact: true }).fill('2027-03-03');
      await admin.getByRole('button', { name: '保存修改…', exact: true }).click();
      const dialog = admin.getByRole('alertdialog', { name: '保存工单修改', exact: true });
      await expect(dialog).toContainText('2027-03-03', { timeout: 30_000 });
      await dialog.getByRole('button', { name: '保存修改', exact: true }).click();
      await expect(admin).toHaveURL(`/orders/${id}`, { timeout: 30_000 });
      expect(await orderFacts(id)).toEqual({ ...before, due: '2027-03-03' });
      await expectNoNextErrorOverlay(admin);
    } finally { await context.close(); }

    if (purpose === '打样') await addDesignToOrder(id);
    await page.goto(`/orders/${id}`);
    const section = page.locator('#change-request');
    const expectDueDateOnly = async (target = page) => {
      const section = target.locator('#change-request');
      await expect(section.getByText('寄样品和打样不能申请修改款式', { exact: false })).toBeVisible();
      await expect(section.getByRole('checkbox')).toHaveCount(0);
      await expect(section.getByLabel(/^修改类别/).locator('option')).toHaveText(['交期']);
    };
    await expectDueDateOnly();
    await page.getByRole('button', { name: '提交工单', exact: true }).click();
    await page.getByRole('button', { name: '确认最新报价并提交', exact: true }).click();
    await expect.poll(async () => (await orderFacts(id)).status, { timeout: 30_000 }).toBe(submitted);
    await expect(page.getByText(submitted === 'PACKING' ? '待打包发货' : '待工厂处理', { exact: true }).first()).toBeVisible({ timeout: 30_000 });
    await expectDueDateOnly();

    // 编辑页在另一个标签页核对，避免中断原页面的刷新。
    const editPage = await page.context().newPage();
    editPage.on('pageerror', (error) => errors.push(error.message));
    await editPage.goto(`/orders/${id}/edit`);
    await expectDueDateOnly(editPage);
    await editPage.close();
    await expect(section.getByRole('heading', { name: '申请取消', exact: true })).toHaveCount(submitted === 'PACKING' ? 1 : 0);
    await section.getByLabel(/^新的承诺交期/).fill('2027-04-04');
    await section.getByLabel('修改原因', { exact: true }).fill('客户推迟收样');
    await section.getByRole('button', { name: /^提交修改申请/ }).click();
    await expect(page.getByRole('button', { name: '撤回申请', exact: true })).toBeVisible();
    expect(await changeRequests(id)).toEqual([{ kind: 'DUE_DATE', status: 'APPROVED' }, { kind: 'DUE_DATE', status: 'PENDING' }]);
    expect(errors).toEqual([]);
  });
}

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

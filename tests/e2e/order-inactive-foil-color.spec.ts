import { randomUUID } from 'node:crypto';
import sharp from 'sharp';
import { expect, test, type Page } from '@playwright/test';
import {
  E2E_PASSWORD,
  E2E_USERS,
  login,
  selectExternalSalesForAdminOrder,
  submitDraftOrderAndWait,
  withDb,
} from './_helpers';

const MESSAGE = '烫金颜色「蓝金」已停用或不可选，请重新选择';
const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aMioAAAAASUVORK5CYII=';

async function setBlueFoilActive(isActive: boolean) {
  await withDb((db) => db.query(
    `UPDATE "Material" SET "isActive"=$1 WHERE category='FOIL' AND name IN ('蓝色','蓝金')`, [isActive]));
}

async function orderFacts(where: 'id' | 'customName', value: string) {
  return withDb(async (db) => (await db.query(
    `SELECT o.status::text,i."frontFoilColors",i."foilColors" FROM "OrderItem" i JOIN "Order" o ON o.id=i."orderId"
     WHERE o."${where}"=$1`, [value])).rows);
}

/** 管理员从新建页保存只有蓝金的草稿，并补上设计图；返回工单编号。 */
async function saveBlueDraft(page: Page, name: string): Promise<string> {
  await page.goto('/orders/new');
  await selectExternalSalesForAdminOrder(page);
  const form = page.locator('[data-slot="order-form-b"]');
  await form.getByRole('textbox', { name: '工单名称', exact: true }).fill(name);
  await form.getByRole('textbox', { name: '收货地址', exact: true }).fill('张三 13800138000 广东省佛山市南海区测试路1号');
  await page.getByLabel('承诺交期', { exact: true }).fill('2099-01-01');
  await chooseOnlyBlue(page);
  await page.getByRole('button', { name: '保存草稿', exact: true }).click();
  await page.waitForURL(/\/orders\/(?!new\b)[a-z0-9]+$/, { timeout: 45_000 });
  const orderId = new URL(page.url()).pathname.split('/')[2]!;
  await withDb((db) => db.query(
    `INSERT INTO "OrderItemDesign" (id,"orderItemId","fileType","fileUrl","fileName","fileSize","uploadedBy")
     SELECT i.id || '-design',i.id,'IMAGE',$2,'design.png',68,o."createdById"
     FROM "OrderItem" i JOIN "Order" o ON o.id=i."orderId" WHERE o.id=$1`, [orderId, PNG]));
  return orderId;
}

async function chooseOnlyBlue(page: Page) {
  const front = page.getByRole('group', { name: '正面烫金颜色', exact: true });
  await front.getByRole('button', { name: '蓝金', exact: true }).click();
  await front.getByRole('button', { name: '移除第 1 色 亚金', exact: true }).click();
  await expect(front.getByRole('button', { name: '蓝金，第 1 色', exact: true })).toBeVisible();
}

test.describe.configure({ timeout: 150_000 });
test.afterEach(() => setBlueFoilActive(true));

test('工作台报价后停用的烫金颜色带入建单时提示重选，重选后才能提交', async ({ page }) => {
  const name = `停用烫金 ${randomUUID()}`;
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await login(page, { username: E2E_USERS.sales.username, password: E2E_PASSWORD, from: '/workbench' });
  const quote = page.getByRole('region', { name: '报价计算', exact: true });
  await expect(quote.getByRole('button', { name: '刷新报价', exact: true })).toBeEnabled({ timeout: 30_000 });
  await chooseOnlyBlue(page);
  await expect(quote.getByRole('button', { name: '刷新报价', exact: true })).toBeEnabled({ timeout: 30_000 });

  await setBlueFoilActive(false);
  // 停用后再次报价说明原因，不继续给出价格。
  await quote.getByRole('button', { name: '刷新报价', exact: true }).click();
  await expect(quote.getByText(MESSAGE)).toBeVisible({ timeout: 30_000 });
  await quote.getByRole('button', { name: '按此款式新建工单', exact: true }).click();
  await expect(page).toHaveURL(/\/orders\/new\?fromWorkbench=/);

  const notice = page.getByRole('status', { name: `第 1 款：${MESSAGE}`, exact: true });
  await expect(notice).toBeVisible();
  const form = page.locator('[data-slot="order-form-b"]');
  const front = form.getByRole('group', { name: '正面烫金颜色', exact: true });
  const foil = form.getByRole('group', { name: '烫金颜色', exact: true });
  await expect(front.getByRole('button', { name: '移除第 1 色 蓝金', exact: true })).toBeVisible();
  await expect(front.getByRole('button', { name: /^蓝金/ })).toHaveCount(0);
  await expect(foil).toHaveAccessibleDescription(MESSAGE);
  for (const [width, height] of [[375, 667], [1280, 800]]) {
    await page.setViewportSize({ width, height });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await foil.screenshot({ path: test.info().outputPath(`inactive-foil-${width}.png`) });
  }

  await form.getByRole('textbox', { name: '工单名称', exact: true }).fill(name);
  await form.getByRole('textbox', { name: '收货地址', exact: true }).fill('张三 13800138000 广东省佛山市南海区测试路1号');
  await form.locator('input[type="file"]').first().setInputFiles({ name: 'design.png', mimeType: 'image/png',
    buffer: await sharp({ create: { width: 64, height: 64, channels: 3, background: 'white' } }).png().toBuffer() });
  const submit = page.getByRole('button', { name: '创建并提交', exact: true });
  const review = page.getByRole('dialog');
  await submit.click();
  await expect(page.locator('[data-slot="order-form-errors"]').getByRole('button')).toHaveText([`第 1 款：${MESSAGE}`]);
  await expect(front.getByRole('button').first()).toBeFocused();
  await expect(review).toHaveCount(0);

  await front.getByRole('button', { name: '红金', exact: true }).click();
  await front.getByRole('button', { name: '移除第 1 色 蓝金', exact: true }).click();
  await expect(notice).toHaveCount(0);
  await expect(page.locator('[data-slot="order-form-errors"]')).toHaveCount(0);
  await expect(submit).toBeEnabled({ timeout: 30_000 });
  await submit.click();
  await expect(review).toContainText('烫金 红金');
  await review.getByRole('button', { name: /^(确认提交并申请核价|确认无误，提交)$/ }).click();
  await expect.poll(() => orderFacts('customName', name), { timeout: 30_000 })
    .toEqual([expect.objectContaining({ frontFoilColors: ['红色'], foilColors: ['红色'] })]);
  expect(errors).toEqual([]);
});

test('已打开的建单页和已保存的草稿都不能用停用颜色建单或提交，已受理工单保留原色', async ({ page }) => {
  await login(page, { username: E2E_USERS.owner.username, password: E2E_PASSWORD, from: '/orders' });
  const submitted = await saveBlueDraft(page, `停用烫金已受理 ${randomUUID()}`);
  await page.reload();
  await submitDraftOrderAndWait(page);
  const accepted = await orderFacts('id', submitted);
  expect(accepted).toEqual([expect.objectContaining({ frontFoilColors: ['蓝色'] })]);

  const draft = await saveBlueDraft(page, `停用烫金草稿 ${randomUUID()}`);
  const openName = `停用烫金打开页 ${randomUUID()}`;
  await page.goto('/orders/new');
  await selectExternalSalesForAdminOrder(page);
  const form = page.locator('[data-slot="order-form-b"]');
  await form.getByRole('textbox', { name: '工单名称', exact: true }).fill(openName);
  await form.getByRole('textbox', { name: '收货地址', exact: true }).fill('张三 13800138000 广东省佛山市南海区测试路1号');
  await page.getByLabel('承诺交期', { exact: true }).fill('2099-01-01');
  await chooseOnlyBlue(page);
  const save = page.getByRole('button', { name: '保存草稿', exact: true });
  await expect(page.locator('[data-slot="order-form-rail"]').getByText('机烫费', { exact: true })).toBeVisible({ timeout: 30_000 });

  await setBlueFoilActive(false);
  await save.click();
  await expect(page.locator('[data-slot="order-form-errors"]')).toContainText(MESSAGE, { timeout: 30_000 });
  await expect(page).toHaveURL(/\/orders\/new/);
  expect(await orderFacts('customName', openName)).toEqual([]);

  await page.goto(`/orders/${draft}`);
  await page.getByRole('button', { name: '提交工单', exact: true }).click();
  await expect(page.getByText(MESSAGE).first()).toBeVisible({ timeout: 30_000 });
  expect(await orderFacts('id', draft)).toEqual([{ status: 'DRAFT', frontFoilColors: ['蓝色'], foilColors: ['蓝色'] }]);

  expect(await orderFacts('id', submitted)).toEqual(accepted);
  await page.goto(`/orders/${submitted}`);
  await expect(page.getByText('蓝金').first()).toBeVisible();
});

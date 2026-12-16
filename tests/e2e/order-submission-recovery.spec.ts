import { randomUUID } from 'node:crypto';
import AxeBuilder from '@axe-core/playwright';
import sharp from 'sharp';
import { test, expect, type Page } from '@playwright/test';
import { serveDesignUploads } from './_design-upload';
import { E2E_PASSWORD, E2E_USERS } from './global-setup';
import { login, withDb } from './_helpers';

const SUBMIT_CALL = /^\["[a-z0-9]+","create-order-quote-v2:[a-f\d]{64}"\]$/;
const RESULT_CALL = /^\["[a-z0-9]+"\]$/;

const orders = (name: string) => withDb(async (db) => (await db.query<{ id: string; orderNo: string; status: string }>(
  'SELECT id,"orderNo",status FROM "Order" WHERE "customName"=$1', [name])).rows);
const submissions = (orderId: string) => withDb(async (db) => Number((await db.query(
  `SELECT COUNT(*) FROM "OrderLog" WHERE "orderId"=$1 AND action='STATUS_CHANGE' AND remark='提交工单'`, [orderId])).rows[0].count));

async function openReview(page: Page, name: string) {
  await login(page, { username: E2E_USERS.sales.username, password: E2E_PASSWORD, from: '/orders/new' });
  const form = page.locator('[data-slot="order-form-b"]');
  await form.getByRole('textbox', { name: '工单名称', exact: true }).fill(name);
  await form.getByRole('spinbutton', { name: '数量', exact: true }).fill('1000');
  await form.getByRole('textbox', { name: '收货地址', exact: true }).fill('张三 13800138000 广东省佛山市南海区测试路1号');
  await form.locator('input[type="file"]').first().setInputFiles({ name: 'design.png', mimeType: 'image/png',
    buffer: await sharp({ create: { width: 64, height: 64, channels: 3, background: 'white' } }).png().toBuffer() });
  await page.getByRole('button', { name: '创建并提交', exact: true }).click();
  const review = page.getByRole('dialog');
  await expect(review.getByText('提交前复核', { exact: true })).toBeVisible({ timeout: 30_000 });
  return review;
}

const confirm = (page: Page) => page.getByRole('dialog')
  .getByRole('button', { name: /^(确认提交并申请核价|确认无误，提交)$/ }).click();

for (const viewport of [{ width: 375, height: 667 }, { width: 1280, height: 800 }]) {
  test(`设计文件无法上传时可以退出复核并打开已建工单 ${viewport.width}px`, async ({ page }) => {
    test.setTimeout(120_000);
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    const name = `上传失败 ${randomUUID()}`;
    await page.setViewportSize(viewport);
    const review = await openReview(page, name);
    await confirm(page);
    await expect(review.getByRole('button', { name: '继续完成', exact: true })).toBeEnabled({ timeout: 45_000 });
    const [order] = await orders(name);
    await expect(review.getByRole('alert')).toContainText('design.png');
    await expect(review.getByRole('alert')).toContainText('1 个设计文件尚未上传，离开或刷新后需要重新选择');

    for (const colorScheme of ['light', 'dark'] as const) {
      await page.emulateMedia({ colorScheme });
      await page.evaluate((scheme) => document.documentElement.classList.toggle('dark', scheme === 'dark'), colorScheme);
      await expect.poll(() => page.evaluate(() => document.getAnimations().length)).toBe(0);
      expect(await review.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
      expect((await new AxeBuilder({ page }).include('[role="dialog"]').analyze()).violations).toEqual([]);
    }

    // 返回和 Esc 都能退出，已建工单的入口仍在，重新打开后可以继续。
    await review.getByRole('button', { name: '返回', exact: true }).click();
    await expect(review).toHaveCount(0);
    const created = page.getByRole('region', { name: '工单草稿已创建', exact: true });
    await expect(created).toContainText(order.orderNo);
    await created.getByRole('button', { name: '继续完成', exact: true }).click();
    await expect(review.getByRole('button', { name: '继续完成', exact: true })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(review).toHaveCount(0);

    await created.getByRole('link', { name: '打开工单', exact: true }).click();
    const leave = page.getByRole('alertdialog').or(page.getByRole('dialog'));
    await expect(leave).toContainText('1 个未上传的设计文件将丢失');
    await leave.getByRole('button', { name: '放弃修改并离开', exact: true }).click();
    await page.waitForURL(`**/orders/${order.id}`);
    expect(await orders(name)).toEqual([{ ...order, status: 'DRAFT' }]);
    expect(errors).toEqual([]);
  });
}

test('提交成功但回执中断时，核对原工单后直接显示已提交', async ({ page }) => {
  test.setTimeout(120_000);
  const name = `回执中断 ${randomUUID()}`;
  await serveDesignUploads(page);
  let submitted = 0;
  await page.route((url) => url.pathname === '/orders/new', async (route) => {
    if (route.request().method() !== 'POST' || !SUBMIT_CALL.test(route.request().postData() ?? '')) return route.fallback();
    submitted += 1;
    await route.fetch();
    return route.abort('connectionreset');
  });
  await openReview(page, name);
  await confirm(page);
  await expect(page.getByRole('button', { name: '再建一单', exact: true })).toBeVisible({ timeout: 45_000 });
  const [order, ...others] = await orders(name);
  expect(others).toEqual([]);
  expect(order.status).not.toBe('DRAFT');
  expect(submitted).toBe(1);
  expect(await submissions(order.id)).toBe(1);
});

test('提交结果暂时无法核对时不重复提交，恢复连接后继续完成', async ({ page }) => {
  test.setTimeout(120_000);
  const name = `断线核对 ${randomUUID()}`;
  await serveDesignUploads(page);
  let offline = true;
  let submitted = 0;
  await page.route((url) => url.pathname === '/orders/new', async (route) => {
    const body = route.request().method() === 'POST' ? route.request().postData() ?? '' : '';
    if (SUBMIT_CALL.test(body)) {
      submitted += 1;
      await route.fetch();
      return route.abort('connectionreset');
    }
    if (offline && RESULT_CALL.test(body)) return route.abort('connectionreset');
    return route.fallback();
  });
  const review = await openReview(page, name);
  await confirm(page);
  await expect(review.getByRole('alert')).toContainText('暂时无法确认工单是否已提交', { timeout: 45_000 });
  await expect(review.getByRole('link', { name: '打开工单', exact: true })).toBeVisible();
  await review.getByRole('button', { name: '继续完成', exact: true }).click();
  await expect(review.getByRole('button', { name: '继续完成', exact: true })).toBeEnabled();
  await expect(review.getByRole('alert')).toContainText('暂时无法确认工单是否已提交');
  expect(submitted).toBe(1);
  offline = false;
  await review.getByRole('button', { name: '继续完成', exact: true }).click();
  await expect(page.getByRole('button', { name: '再建一单', exact: true })).toBeVisible({ timeout: 45_000 });
  const [order] = await orders(name);
  expect(order.status).not.toBe('DRAFT');
  expect(submitted).toBe(1);
  expect(await submissions(order.id)).toBe(1);
});

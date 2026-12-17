import { randomUUID } from 'node:crypto';
import AxeBuilder from '@axe-core/playwright';
import sharp from 'sharp';
import { expect, test, type Page } from '@playwright/test';
import { serveDesignUploads } from './_design-upload';
import { E2E_PASSWORD, E2E_USERS } from './global-setup';
import { login, selectExternalSalesForAdminOrder, withDb } from './_helpers';

const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });
const image = async (name: string) => ({ name, mimeType: 'image/png',
  buffer: await sharp({ create: { width: 64, height: 64, channels: 3, background: 'white' } }).png().toBuffer() });

const saved = (receiverName: string) => withDb(async (db) => (await db.query<{ id: string; status: string; files: string[] }>(
  `SELECT o.id, o.status::text AS status, ARRAY(SELECT d."fileName" FROM "OrderItemDesign" d JOIN "OrderItem" i ON i.id=d."orderItemId"
     WHERE i."orderId"=o.id ORDER BY d."fileName") AS files FROM "Order" o WHERE o."receiverName"=$1`, [receiverName])).rows);

for (const actor of ['sales', 'owner'] as const) {
  test(`${actor}: 设计文件已保存但没有收到结果，继续完成后工单里只有一份`, async ({ page }) => {
    test.setTimeout(120_000);
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    const uploads = await serveDesignUploads(page);
    uploads.loseNextResult = true;
    const receiverName = `图稿${randomUUID().slice(0, 8)}`;
    await login(page, { username: E2E_USERS[actor].username, password: E2E_PASSWORD, from: '/orders/new' });
    const form = page.locator('[data-slot="order-form-b"]');
    if (actor === 'owner') await selectExternalSalesForAdminOrder(page);
    await form.getByRole('textbox', { name: '工单名称', exact: true }).fill(`重新上传 ${receiverName}`);
    await form.getByRole('spinbutton', { name: '数量', exact: true }).fill('1000');
    await form.getByRole('textbox', { name: '收货地址', exact: true }).fill(`${receiverName} 13800138000 广东省佛山市南海区测试路1号`);
    await form.locator('input[type="file"]').first().setInputFiles(await image('正面.png'));
    await button(page, '创建并提交').click();
    const review = page.getByRole('dialog');
    await review.getByRole('button', { name: /^(确认提交并申请核价|确认无误，提交)$/ }).click();
    await expect(review.getByRole('alert')).toContainText('正面.png：没有收到保存结果', { timeout: 45_000 });
    expect(await saved(receiverName)).toEqual([expect.objectContaining({ status: 'DRAFT', files: ['正面.png'] })]);

    await review.getByRole('button', { name: '继续完成', exact: true }).click();
    await expect.poll(async () => (await saved(receiverName))[0]?.status, { timeout: 45_000 }).not.toBe('DRAFT');
    expect(await saved(receiverName)).toEqual([expect.objectContaining({ files: ['正面.png'] })]);
    expect(errors).toEqual([]);
  });
}

test('sales: 打样的设计文件没有收到保存结果时列表照实显示，重新上传不多出一份，再次选择仍可另存', async ({ page }) => {
  test.setTimeout(120_000);
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const uploads = await serveDesignUploads(page);
  const receiverName = `打样${randomUUID().slice(0, 8)}`;
  await login(page, { username: E2E_USERS.sales.username, password: E2E_PASSWORD, from: '/workbench' });
  await expect(button(page, '打样')).toBeEnabled();
  await button(page, '打样').click();
  await page.getByRole('spinbutton', { name: '数量', exact: true }).fill('3');
  await page.getByLabel('收货地址', { exact: true }).fill('广东省佛山市南海区测试路1号');
  await page.getByLabel('收货人', { exact: true }).fill(receiverName);
  await page.getByLabel('手机号', { exact: true }).fill('13800138000');
  await page.getByLabel('收件省份').selectOption('广东');
  await button(page, '核对费用').click();
  await expect(button(page, '保存工单')).toBeEnabled({ timeout: 30_000 });
  await button(page, '保存工单').click();
  const files = page.getByLabel('上传设计文件', { exact: true });
  await expect(files).toBeEnabled();

  uploads.loseNextResult = true;
  await files.setInputFiles(await image('正面.png'));
  await expect(page.getByRole('alert').filter({ hasText: '正面.png：没有收到保存结果' })).toBeVisible();
  await expect(page.getByText('设计文件（1）', { exact: true })).toBeVisible();
  const retry = button(page, '重新上传 1 个文件');
  for (const [width, height] of [[375, 667], [1280, 800]] as const) {
    await page.setViewportSize({ width, height });
    for (const theme of ['light', 'dark'] as const) {
      await page.evaluate((value) => document.documentElement.classList.toggle('dark', value === 'dark'), theme);
      await expect.poll(() => page.evaluate(() => document.getAnimations().length)).toBe(0);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
      expect((await retry.boundingBox())!.height).toBeGreaterThanOrEqual(44);
      await retry.scrollIntoViewIfNeeded();
      expect((await new AxeBuilder({ page }).include('main').analyze()).violations).toEqual([]);
      await page.screenshot({ path: test.info().outputPath(`retry-${theme}-${width}.png`) });
    }
  }
  await page.evaluate(() => document.documentElement.classList.remove('dark'));

  await retry.click();
  await expect(page.getByText('已上传 1 个设计文件', { exact: true })).toBeVisible();
  await expect(retry).toHaveCount(0);
  await expect(page.getByText('设计文件（1）', { exact: true })).toBeVisible();
  expect(await saved(receiverName)).toEqual([expect.objectContaining({ files: ['正面.png'] })]);

  await files.setInputFiles(await image('正面.png'));
  await expect(page.getByText('设计文件（2）', { exact: true })).toBeVisible();
  expect(await saved(receiverName)).toEqual([expect.objectContaining({ files: ['正面.png', '正面.png'] })]);
  expect(errors).toEqual([]);
});

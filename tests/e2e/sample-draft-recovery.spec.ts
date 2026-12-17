import { randomUUID } from 'node:crypto';
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import sharp from 'sharp';
import { serveDesignUploads } from './_design-upload';
import { E2E_PASSWORD, E2E_USERS } from './global-setup';
import { login, selectExternalSalesForAdminOrder, withDb } from './_helpers';

type Actor = 'owner' | 'sales';
type Purpose = '寄样品' | '打样';
const CREATE_CALL = /^\[null,\{/;

const orders = (receiverName: string) => withDb(async (db) => (await db.query<{ id: string; orderNo: string; receiverAddress: string }>(
  'SELECT id,"orderNo","receiverAddress" FROM "Order" WHERE "receiverName"=$1 ORDER BY "createdAt"', [receiverName])).rows);

const designNames = (orderId: string) => withDb(async (db) => (await db.query<{ fileName: string }>(
  'SELECT d."fileName" FROM "OrderItemDesign" d JOIN "OrderItem" i ON i.id=d."orderItemId" WHERE i."orderId"=$1 ORDER BY d."uploadedAt"', [orderId]))
  .rows.map((row) => row.fileName));

async function openEntry(page: Page, actor: Actor, entry: '/workbench' | '/orders/new' = '/workbench') {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await login(page, { username: E2E_USERS[actor].username, password: E2E_PASSWORD, from: entry });
  await expect(page.getByRole('button', { name: '寄样品', exact: true })).toBeEnabled();
  return errors;
}

async function fillSample(page: Page, actor: Actor, purpose: Purpose, receiverName: string) {
  await page.getByRole('button', { name: purpose, exact: true }).click();
  if (actor === 'owner') await selectExternalSalesForAdminOrder(page);
  if (purpose === '寄样品') {
    await page.getByLabel('样品名称').fill(`回执寄样 ${receiverName}`);
    await page.getByLabel('样品数量').fill('2');
  } else {
    await page.getByRole('spinbutton', { name: '数量', exact: true }).fill('3');
  }
  await page.getByLabel('收货地址', { exact: true }).fill('浙江省杭州市测试路三号');
  await page.getByLabel('收货人', { exact: true }).fill(receiverName);
  await page.getByLabel('手机号', { exact: true }).fill('13800000000');
  await page.getByLabel('收件省份').selectOption('浙江');
}

async function quoteAndSave(page: Page) {
  await page.getByRole('button', { name: '核对费用', exact: true }).click();
  const save = page.getByRole('button', { name: '保存工单', exact: true });
  await expect(save).toBeEnabled({ timeout: 30_000 });
  await save.click();
}

/** 建单已写入数据库，但浏览器没有收到结果。 */
async function loseCreateResponse(page: Page) {
  let lost = false;
  await page.route((url) => url.pathname === '/workbench', async (route) => {
    const request = route.request();
    if (lost || request.method() !== 'POST' || !CREATE_CALL.test(request.postData() ?? '')) return route.fallback();
    lost = true;
    await route.fetch();
    return route.abort('connectionreset');
  });
}

for (const [actor, purpose] of [['sales', '寄样品'], ['owner', '打样']] as const) {
  test(`${actor}: 工作台保存${purpose}后没有收到结果，刷新后再保存仍是原工单`, async ({ page }) => {
    test.setTimeout(120_000);
    const errors = await openEntry(page, actor);
    const receiverName = `回执${randomUUID().slice(0, 8)}`;
    await fillSample(page, actor, purpose, receiverName);
    await loseCreateResponse(page);
    await quoteAndSave(page);
    await expect(page.getByRole('alert').filter({ hasText: /保存/ })).toBeVisible();
    const [order] = await orders(receiverName);
    expect(order).toBeTruthy();

    await page.reload();
    await expect(page.getByLabel('收货人', { exact: true })).toHaveValue(receiverName);
    await quoteAndSave(page);
    await expect(page.getByRole('button', { name: '查看已保存工单', exact: true })).toBeVisible();
    expect(await orders(receiverName)).toEqual([order]);
    await page.getByRole('button', { name: '查看已保存工单', exact: true }).click();
    await page.waitForURL(`**/orders/${order.id}`);
    await expect(page.getByRole('button', { name: '提交工单', exact: true })).toBeEnabled({ timeout: 30_000 });

    // 完成后再次打开是空白的样品表单，不会带着已完成工单的内容再保存一次。
    await page.goto('/workbench');
    await expect(page.getByLabel('收货人', { exact: true })).toHaveValue('');
    await expect(page.getByRole('button', { name: '查看已保存工单', exact: true })).toHaveCount(0);
    expect(errors).toEqual([]);
  });

  test(`${actor}: 工作台保存${purpose}后没有收到结果，修改地址再保存时先提示核对原工单`, async ({ page }) => {
    test.setTimeout(120_000);
    const errors = await openEntry(page, actor);
    const receiverName = `改址${randomUUID().slice(0, 8)}`;
    await fillSample(page, actor, purpose, receiverName);
    await loseCreateResponse(page);
    await quoteAndSave(page);
    await expect(page.getByRole('alert').filter({ hasText: /保存/ })).toBeVisible();
    const [order] = await orders(receiverName);

    await page.getByLabel('收货地址', { exact: true }).fill('浙江省杭州市测试路五号');
    await quoteAndSave(page);
    const notice = page.getByRole('status').filter({ hasText: order.orderNo });
    await expect(notice).toBeVisible();
    await expect(notice.getByRole('link', { name: '打开工单', exact: true })).toHaveAttribute('href', `/orders/${order.id}`);
    expect(await orders(receiverName)).toEqual([order]);
    if (purpose === '寄样品') await checkNotice(page);

    // 确实需要第二张时，由使用者明确选择另建。
    await notice.getByRole('button', { name: '按当前内容另建工单', exact: true }).click();
    await expect(notice).toHaveCount(0);
    await expect(page.getByLabel('收货地址', { exact: true })).toHaveValue('浙江省杭州市测试路五号');
    await page.getByRole('button', { name: '保存工单', exact: true }).click();
    await expect(page.getByRole('button', { name: '查看已保存工单', exact: true })).toBeVisible();
    expect((await orders(receiverName)).map((row) => row.receiverAddress)).toEqual(['浙江省杭州市测试路三号', '浙江省杭州市测试路五号']);
    expect(errors).toEqual([]);
  });
}

for (const [actor, entry] of [['sales', '/workbench'], ['owner', '/orders/new']] as const) {
  test(`${actor}: ${entry} 打样上传的设计图在原页面可以核对和删除`, async ({ page }) => {
    test.setTimeout(120_000);
    const errors = await openEntry(page, actor, entry);
    const receiverName = `图稿${randomUUID().slice(0, 8)}`;
    await fillSample(page, actor, '打样', receiverName);
    await serveDesignUploads(page);
    await quoteAndSave(page);
    const files = page.getByLabel('上传设计文件', { exact: true });
    await expect(files).toBeEnabled();
    await expect(page.getByText('暂无设计图', { exact: false })).toBeVisible();
    for (const [index, name] of ['正面.png', '背面.png'].entries()) {
      await files.setInputFiles({ name, mimeType: 'image/png',
        buffer: await sharp({ create: { width: 64, height: 64, channels: 3, background: 'white' } }).png().toBuffer() });
      await expect(page.getByText(`设计文件（${index + 1}）`, { exact: true })).toBeVisible();
      await expect(page.getByRole('link', { name: `查看原图：${name}`, exact: true })).toBeVisible();
    }
    await expect(page.getByText('暂无设计图', { exact: false })).toHaveCount(0);

    if (entry === '/workbench') {
      await page.reload();
      await expect(page.getByText('设计文件（2）', { exact: true })).toBeVisible();
    }
    const [order] = await orders(receiverName);
    await page.getByRole('listitem').filter({ hasText: '正面.png' }).getByRole('button', { name: '删除', exact: true }).click();
    await expect(page.getByText('设计文件（1）', { exact: true })).toBeVisible();
    await expect(page.getByText('正面.png')).toHaveCount(0);
    expect(await designNames(order.id)).toEqual(['背面.png']);
    expect(errors).toEqual([]);
  });
}

async function checkNotice(page: Page) {
  const viewport = page.viewportSize()!;
  for (const [width, height] of [[375, 667], [1280, 800]]) {
    await page.setViewportSize({ width, height });
    for (const theme of ['light', 'dark']) {
      await page.evaluate((value) => document.documentElement.classList.toggle('dark', value === 'dark'), theme);
      await expect.poll(() => page.evaluate(() => document.getAnimations().length)).toBe(0);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
      expect((await new AxeBuilder({ page }).include('main [data-slot="action-notice"]').analyze()).violations).toEqual([]);
      await page.locator('main [data-slot="action-notice"]').screenshot({ path: test.info().outputPath(`notice-${theme}-${width}.png`) });
    }
  }
  await page.evaluate(() => document.documentElement.classList.remove('dark'));
  await page.setViewportSize(viewport);
}

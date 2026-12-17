import { randomUUID } from 'node:crypto';
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import sharp from 'sharp';
import { serveDesignUploads } from './_design-upload';
import { E2E_PASSWORD, E2E_USERS } from './global-setup';
import { login, selectExternalSalesForAdminOrder, withDb } from './_helpers';

type Actor = 'owner' | 'sales';

const form = (page: Page) => page.locator('[data-slot="order-form-b"]');
const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });
const batch = (page: Page) => page.getByRole('navigation', { name: '待建工单', exact: true });
const leaveDialog = (page: Page) => page.getByRole('alertdialog');

const orders = (receiverName: string) => withDb(async (db) => (await db.query<{ id: string; orderNo: string; purpose: string; status: string; files: string[] }>(
  `SELECT o.id, o."orderNo", o.purpose, o.status,
     ARRAY(SELECT d."fileName" FROM "OrderItemDesign" d JOIN "OrderItem" i ON i.id=d."orderItemId" WHERE i."orderId"=o.id ORDER BY d."fileName") AS files
   FROM "Order" o WHERE o."receiverName"=$1 ORDER BY o."createdAt"`, [receiverName])).rows);

const sampleCache = (page: Page) => page.evaluate(() => Object.keys(sessionStorage)
  .filter((key) => key.startsWith('order-create-purpose:') || key.startsWith('workbench-sample:')));

/** 工单详情显示完整后再跳转，中途取消加载会被 WebKit 报成页面错误。 */
async function expectDetail(page: Page, name: string) {
  await expect(page.getByRole('heading', { level: 1 })).toContainText(name, { timeout: 30_000 });
  await expect(page.locator('main [data-slot="skeleton"]')).toHaveCount(0);
}

async function open(page: Page, actor: Actor, entry: '/orders/new' | '/workbench' = '/orders/new') {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await login(page, { from: entry, username: E2E_USERS[actor].username, password: E2E_PASSWORD });
  await expect(button(page, '寄样品')).toBeEnabled();
  return errors;
}

async function fillOrdinary(page: Page, actor: Actor, receiverName: string) {
  if (actor === 'owner') await selectExternalSalesForAdminOrder(page);
  await form(page).getByRole('textbox', { name: '工单名称', exact: true }).fill(`普通单 ${receiverName}`);
  await form(page).getByRole('spinbutton', { name: '数量', exact: true }).fill('1000');
  await form(page).getByRole('textbox', { name: '收货地址', exact: true }).fill(`${receiverName} 13800138000 广东省佛山市南海区测试路1号`);
}

async function queueDesign(page: Page, name: string) {
  await form(page).locator('input[type="file"]').first().setInputFiles({ name, mimeType: 'image/png',
    buffer: await sharp({ create: { width: 64, height: 64, channels: 3, background: 'white' } }).png().toBuffer() });
  await expect(page.getByTitle(name).first()).toBeVisible();
}

async function createAndSubmit(page: Page) {
  await button(page, '创建并提交').click();
  const review = page.getByRole('dialog');
  await expect(review.getByText('提交前复核', { exact: true })).toBeVisible({ timeout: 30_000 });
  await review.getByRole('button', { name: /^(确认提交并申请核价|确认无误，提交)$/ }).click();
  await expect(button(page, '再建一单')).toBeVisible({ timeout: 45_000 });
}

async function fillSample(page: Page, receiverName: string) {
  await button(page, '寄样品').click();
  await page.getByLabel('样品名称').fill(`寄样 ${receiverName}`);
  await page.getByLabel('收货地址', { exact: true }).fill('浙江省杭州市测试路三号');
  await page.getByLabel('收货人', { exact: true }).fill(receiverName);
  await page.getByLabel('手机号', { exact: true }).fill('13800000000');
  await page.getByLabel('收件省份').selectOption('浙江');
  await button(page, '核对费用').click();
  await expect(button(page, '保存工单')).toBeEnabled({ timeout: 30_000 });
}

async function saveSample(page: Page, receiverName: string) {
  await fillSample(page, receiverName);
  await button(page, '保存工单').click();
  await expect(button(page, '提交工单')).toBeEnabled();
}

test('sales: 寄样完成后查看工单，先提示普通单还没上传的设计文件，留下来可以继续建普通单', async ({ page }) => {
  test.setTimeout(120_000);
  const errors = await open(page, 'sales');
  await serveDesignUploads(page);
  const receiverName = `寄样${randomUUID().slice(0, 8)}`;
  await fillOrdinary(page, 'sales', receiverName);
  await queueDesign(page, '普通单.png');
  await saveSample(page, receiverName);
  const [sample] = await orders(receiverName);

  await button(page, '查看已保存工单').click();
  await expect(leaveDialog(page)).toContainText('本单 1 个未上传的设计文件将丢失');
  await leaveDialog(page).getByRole('button', { name: '继续编辑', exact: true }).click();
  await expect(page).toHaveURL(/\/orders\/new$/);
  await expect(page.getByTitle('普通单.png').first()).toBeVisible();
  await expect(page.getByRole('status').filter({ hasText: sample.orderNo })).toContainText('样品工单');
  expect(await sampleCache(page)).toEqual([]);

  await createAndSubmit(page);
  expect((await orders(receiverName)).map(({ id, purpose, files }) => ({ sample: id === sample.id, purpose, files }))).toEqual([
    { sample: true, purpose: 'SAMPLE_SHIPMENT', files: [] },
    { sample: false, purpose: 'STANDARD', files: ['普通单.png'] },
  ]);
  expect(errors).toEqual([]);
});

test('sales: 寄样提交后确认放弃普通单的文件，直接打开寄样工单，普通单草稿以后仍能建单', async ({ page }) => {
  test.setTimeout(120_000);
  const errors = await open(page, 'sales');
  await serveDesignUploads(page);
  const receiverName = `放弃${randomUUID().slice(0, 8)}`;
  await fillOrdinary(page, 'sales', receiverName);
  await queueDesign(page, '不再需要.png');
  await saveSample(page, receiverName);
  await button(page, '提交工单').click();
  await expect(leaveDialog(page)).toContainText('本单 1 个未上传的设计文件将丢失');
  await leaveDialog(page).getByRole('button', { name: '放弃修改并离开', exact: true }).click();
  const [sample, ...others] = await orders(receiverName);
  await page.waitForURL(`**/orders/${sample.id}`);
  expect(sample.status).not.toBe('DRAFT');
  expect(others).toEqual([]);
  await expectDetail(page, `寄样 ${receiverName}`);

  // 寄样没有占用普通单的建单编号，草稿恢复后照常建单。
  await page.goto('/orders/new');
  await expect(form(page).getByRole('textbox', { name: '工单名称', exact: true })).toHaveValue(`普通单 ${receiverName}`);
  await queueDesign(page, '重新选择.png');
  await createAndSubmit(page);
  expect((await orders(receiverName)).map(({ purpose, files }) => ({ purpose, files }))).toEqual([
    { purpose: 'SAMPLE_SHIPMENT', files: [] }, { purpose: 'STANDARD', files: ['重新选择.png'] },
  ]);
  expect(errors).toEqual([]);
});

test('owner: 批量建单完成寄样后，普通单还没上传的设计文件保留为单独一张工单', async ({ page }) => {
  test.setTimeout(150_000);
  const errors = await open(page, 'owner');
  await serveDesignUploads(page);
  const receiverName = `批量${randomUUID().slice(0, 8)}`;
  await button(page, '＋ 添加工单').click();
  await batch(page).getByRole('button', { name: '工单 1', exact: true }).click();
  await fillOrdinary(page, 'owner', receiverName);
  await queueDesign(page, '批量普通单.png');
  await saveSample(page, receiverName);
  await button(page, '保存并继续下一张').click();

  await expect(batch(page).getByRole('button')).toHaveText(['工单 1 · 已完成', '工单 2', '工单 3']);
  await expect(page.getByTitle('批量普通单.png').first()).toBeVisible();
  const [sample] = await orders(receiverName);
  const notice = page.getByRole('status').filter({ hasText: sample.orderNo });
  await expect(notice).toContainText('普通单');
  await checkNotice(page);

  await button(page, '保存草稿').click();
  await expect(batch(page).getByRole('button', { name: '工单 2 · 已完成', exact: true })).toBeVisible({ timeout: 45_000 });
  await expect(notice).toHaveCount(0);
  expect((await orders(receiverName)).map(({ purpose, files }) => ({ purpose, files }))).toEqual([
    { purpose: 'SAMPLE_SHIPMENT', files: [] }, { purpose: 'STANDARD', files: ['批量普通单.png'] },
  ]);
  await batch(page).getByRole('button', { name: '工单 1 · 已完成', exact: true }).click();
  await expect(page.getByRole('link', { name: '查看工单', exact: true })).toHaveAttribute('href', `/orders/${sample.id}`);
  expect(errors).toEqual([]);
});

for (const finish of ['保存并继续下一张', '提交工单']) {
  test(`owner: 批量寄样以「${finish}」完成后，开始新一批不会再出现旧的寄样工单`, async ({ page }) => {
    test.setTimeout(150_000);
    const errors = await open(page, 'owner');
    const receiverName = `新批${randomUUID().slice(0, 8)}`;
    await button(page, '＋ 添加工单').click();
    await batch(page).getByRole('button', { name: '工单 1', exact: true }).click();
    await selectExternalSalesForAdminOrder(page);
    await saveSample(page, receiverName);
    await button(page, finish).click();
    await expect(batch(page).getByRole('button', { name: '工单 1 · 已完成', exact: true })).toBeVisible({ timeout: 45_000 });
    const cachedAfterCompletion = await sampleCache(page);
    await fillOrdinary(page, 'owner', receiverName);
    await button(page, '保存草稿').click();
    await button(page, '开始新一批').click();
    await fillOrdinary(page, 'owner', receiverName);
    await button(page, '保存草稿').click();
    await page.waitForURL(/\/orders\/(?!new\b)[a-z0-9]+$/, { timeout: 45_000 });
    await expectDetail(page, `普通单 ${receiverName}`);

    await page.goto('/orders/new');
    await expect(button(page, '寄样品')).toBeVisible();
    await expect(button(page, '寄样品')).toHaveAttribute('aria-pressed', 'false');
    await expect(button(page, '查看已保存工单')).toHaveCount(0);
    expect((await orders(receiverName)).map(({ purpose }) => purpose)).toEqual(['SAMPLE_SHIPMENT', 'STANDARD', 'STANDARD']);
    // 寄样完成后，本机不再留有它的填写内容和用途。
    expect(cachedAfterCompletion).toEqual([]);
    expect(errors).toEqual([]);
  });
}

test('sales: 新建页保存寄样没有收到结果，换成普通单再换回来，仍指向原工单', async ({ page }) => {
  test.setTimeout(120_000);
  const errors = await open(page, 'sales');
  const receiverName = `往返${randomUUID().slice(0, 8)}`;
  let lost = false;
  await page.route((url) => url.pathname === '/orders/new', async (route) => {
    const request = route.request();
    if (lost || request.method() !== 'POST' || !request.postData()?.includes('clientSubmissionId')) return route.fallback();
    lost = true;
    await route.fetch();
    return route.abort('connectionreset');
  });
  await fillSample(page, receiverName);
  await button(page, '保存工单').click();
  await expect(page.getByRole('alert').filter({ hasText: '没有收到保存结果' })).toBeVisible();
  const before = await orders(receiverName);
  expect(before).toHaveLength(1);

  await button(page, '局部烫金').click();
  await expect(form(page)).toBeVisible();
  await fillSample(page, receiverName);
  await button(page, '保存工单').click();
  await expect(button(page, '提交工单')).toBeEnabled();
  expect(await orders(receiverName)).toEqual(before);
  expect(errors).toEqual([]);
});

async function checkNotice(page: Page) {
  const viewport = page.viewportSize()!;
  for (const [width, height] of [[375, 667], [1280, 800]]) {
    await page.setViewportSize({ width, height });
    for (const theme of ['light', 'dark']) {
      await page.evaluate((value) => document.documentElement.classList.toggle('dark', value === 'dark'), theme);
      await expect.poll(() => page.evaluate(() => document.getAnimations().length)).toBe(0);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
      const region = page.getByRole('region', { name: '批量新建工单', exact: true });
      expect((await new AxeBuilder({ page }).include('section[aria-label="批量新建工单"]').analyze()).violations).toEqual([]);
      await region.screenshot({ path: test.info().outputPath(`batch-${theme}-${width}.png`) });
    }
  }
  await page.evaluate(() => document.documentElement.classList.remove('dark'));
  await page.setViewportSize(viewport);
}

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
const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });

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

const purposeButton = (page: Page, name: string) => page.getByRole('group', { name: '工单类型', exact: true }).getByRole('button', { name, exact: true });

for (const [actor, entry] of [['sales', '/workbench'], ['owner', '/workbench'], ['sales', '/orders/new']] as const) {
  test(`${actor}: ${entry} 没填完的打样，刷新后保留款式、数量和已填的尺寸`, async ({ page }) => {
    test.setTimeout(120_000);
    const errors = await openEntry(page, actor, entry);
    const receiverName = `半填${randomUUID().slice(0, 8)}`;
    await purposeButton(page, '专版烫金').click();
    await fillSample(page, actor, '打样', receiverName);
    const custom = page.getByRole('checkbox', { name: '改尺寸（转管理员终价）' });
    const width = page.getByRole('spinbutton', { name: '宽度', exact: true });
    const height = page.getByRole('spinbutton', { name: '高度', exact: true });
    const quantity = page.getByRole('spinbutton', { name: '数量', exact: true });
    await custom.check();
    await width.fill('88');
    await height.fill('');

    await page.reload();
    await expect(page.getByLabel('收货人', { exact: true })).toHaveValue(receiverName);
    await expect(purposeButton(page, '打样')).toHaveAttribute('aria-pressed', 'true');
    await expect(custom).toBeChecked();
    await expect(width).toHaveValue('88');
    await expect(height).toHaveValue('');
    await expect(quantity).toHaveValue('3');
    await button(page, '核对费用').click();
    await expect(page.getByRole('alert').filter({ hasText: '实际宽度和高度必须同时填写' })).toBeVisible();

    // 数量清空后同样只是没填完，不会变回默认的 1000 个。
    await height.fill('162');
    await quantity.fill('');
    await page.reload();
    await expect(height).toHaveValue('162');
    await expect(quantity).toHaveValue('');
    await quantity.fill('5');
    await button(page, '核对费用').click();
    await expect(button(page, '保存工单')).toBeEnabled({ timeout: 30_000 });
    await button(page, '保存工单').click();
    await expect(button(page, '提交工单')).toBeEnabled();
    expect(await withDb(async (db) => (await db.query(
      `SELECT i.quantity, i."pricingRoute", i."actualWidthMm"::float8 AS width, i."actualHeightMm"::float8 AS height
       FROM "OrderItem" i JOIN "Order" o ON o.id=i."orderId" WHERE o."receiverName"=$1`, [receiverName])).rows))
      .toEqual([{ quantity: 5, pricingRoute: 'CUSTOM_SINGLE_FLAT_FOIL', width: 88, height: 162 }]);
    expect(errors).toEqual([]);
  });
}

test('sales: 工作台缓存的打样款式无法恢复时说明原因，原内容另外保留', async ({ page }) => {
  const errors = await openEntry(page, 'sales');
  const receiverName = `缺损${randomUUID().slice(0, 8)}`;
  await fillSample(page, 'sales', '打样', receiverName);
  await expect.poll(() => page.evaluate(() => JSON.stringify(sessionStorage))).toContain(receiverName);
  const stored = await page.evaluate(() => {
    const key = Object.keys(sessionStorage).find((name) => name.startsWith('workbench-sample:'))!;
    const saved = JSON.parse(sessionStorage.getItem(key)!);
    const broken = JSON.stringify({ ...saved, item: { ...saved.item, crafts: null } });
    sessionStorage.setItem(key, broken);
    return { key, broken };
  });
  await page.reload();
  const notice = page.getByRole('status').filter({ hasText: '款式无法恢复' });
  await expect(notice).toBeVisible();
  await expect(page.getByLabel('收货人', { exact: true })).toHaveValue(receiverName);
  expect(await page.evaluate((value) => Object.values(sessionStorage).includes(value), stored.broken)).toBe(true);
  await checkNotice(page);

  await page.evaluate((key) => sessionStorage.setItem(key, '{'), stored.key);
  await page.reload();
  await expect(page.getByRole('status').filter({ hasText: '样品内容无法恢复' })).toBeVisible();
  expect(await page.evaluate(() => Object.values(sessionStorage).includes('{'))).toBe(true);
  expect(errors).toEqual([]);
});

for (const [actor, entry] of [['sales', '/workbench'], ['owner', '/orders/new']] as const) {
  test(`${actor}: ${entry} 选了更大的寄样包装后刷新，仍显示原选择并可改回最小包装`, async ({ page }) => {
    test.setTimeout(120_000);
    const errors = await openEntry(page, actor, entry);
    const receiverName = `包装${randomUUID().slice(0, 8)}`;
    await fillSample(page, actor, '寄样品', receiverName);
    const packing = page.getByLabel('包装规格', { exact: true });
    const shown = () => packing.evaluate((select: HTMLSelectElement) => select.selectedOptions[0]!.textContent);
    const packagingFee = page.locator('dl > div').filter({ hasText: '包装费' }).getByRole('definition');
    const quote = async () => {
      await button(page, '核对费用').click();
      await expect(button(page, '保存工单')).toBeEnabled({ timeout: 30_000 });
    };
    await quote();
    const smallestFee = await packagingFee.textContent();
    const larger = await packing.locator('option').last().evaluate((option: HTMLOptionElement) => ({ code: option.value, label: option.text }));
    await packing.selectOption(larger.code);
    await quote();
    const largerFee = await packagingFee.textContent();
    expect(largerFee).not.toBe(smallestFee);
    expect(larger.label).toContain(largerFee!);

    // 刷新后还没有包装列表，也不能显示成另一种包装。
    await page.reload();
    await expect(page.getByLabel('收货人', { exact: true })).toHaveValue(receiverName);
    await expect.poll(shown).toBe('原来选的包装，核对费用后显示规格');
    await expect(packing).toHaveValue(larger.code);
    await quote();
    expect(await shown()).toBe(larger.label);
    await expect(packagingFee).toHaveText(largerFee!);

    // 不核对原包装，直接改回最小包装。
    await page.reload();
    await expect.poll(shown).toBe('原来选的包装，核对费用后显示规格');
    await packing.selectOption({ label: '最小包装' });
    await expect(packing.locator('option')).toHaveText(['最小包装']);
    await quote();
    await expect(packagingFee).toHaveText(smallestFee!);

    await packing.selectOption(larger.code);
    await page.reload();
    await expect.poll(shown).toBe('原来选的包装，核对费用后显示规格');
    await quote();
    await button(page, '保存工单').click();
    await expect(button(page, '提交工单')).toBeEnabled({ timeout: 30_000 });
    expect(await withDb(async (db) => (await db.query<{ code: string | null }>(
      'SELECT "samplePackagingRuleCode" AS code FROM "Order" WHERE "receiverName"=$1', [receiverName])).rows)).toEqual([{ code: larger.code }]);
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

import { randomUUID } from 'node:crypto';
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page, type Route } from '@playwright/test';
import sharp from 'sharp';
import { serveDesignUploads } from './_design-upload';
import { E2E_PASSWORD, E2E_USERS } from './global-setup';
import { login, selectExternalSalesForAdminOrder } from './_helpers';

type Actor = 'owner' | 'sales';

const sidebar = (page: Page) => page.getByRole('navigation', { name: '后台主导航', exact: true });
const breadcrumbParent = (page: Page) => page.locator('[data-slot="breadcrumb-link"]').last();
const orderName = (page: Page) => page.getByRole('textbox', { name: '工单名称', exact: true });
const leaveDialog = (page: Page) => page.getByRole('alertdialog');

async function open(page: Page, actor: Actor, entry: '/orders/new' | '/workbench') {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await login(page, { from: entry, username: E2E_USERS[actor].username, password: E2E_PASSWORD });
  await expect(page.getByRole('button', { name: '寄样品', exact: true })).toBeEnabled();
  return errors;
}

const image = async (name: string) => ({ name, mimeType: 'image/png',
  buffer: await sharp({ create: { width: 64, height: 64, channels: 3, background: 'white' } }).png().toBuffer() });

async function queueDesign(page: Page, name: string) {
  await page.locator('[data-slot="order-form-b"] input[type="file"]').first().setInputFiles(await image(name));
  await expect(page.getByTitle(name).first()).toBeVisible();
}

for (const actor of ['owner', 'sales'] as const) {
  test(`${actor}: 面包屑和侧栏离开建单页前，先提示未上传的设计文件`, async ({ page }) => {
    const errors = await open(page, actor, '/orders/new');
    await queueDesign(page, '待上传.png');
    const menuLink = sidebar(page).getByRole('link', { name: actor === 'owner' ? '工单列表' : '工作台', exact: true });
    for (const link of [breadcrumbParent(page), menuLink]) {
      await link.click();
      await expect(leaveDialog(page)).toContainText('本单 1 个未上传的设计文件将丢失');
      await leaveDialog(page).getByRole('button', { name: '继续编辑', exact: true }).click();
      await expect(leaveDialog(page)).toHaveCount(0);
      await expect(link).toBeFocused();
      await expect(page).toHaveURL(/\/orders\/new$/);
      await expect(page.getByTitle('待上传.png').first()).toBeVisible();
    }
    const target = await menuLink.getAttribute('href');
    await menuLink.click();
    await leaveDialog(page).getByRole('button', { name: '放弃修改并离开', exact: true }).click();
    await page.waitForURL((url) => url.pathname === target);
    expect(errors).toEqual([]);
  });
}

test('sales: 还没自动保存的文字，从侧栏离开时先存为草稿，回来后恢复', async ({ page }) => {
  const errors = await open(page, 'sales', '/orders/new');
  // 停掉表单 900 毫秒后的自动保存，内容只能由离开时保存。
  await page.evaluate(() => {
    const original = window.setTimeout.bind(window);
    window.setTimeout = ((handler: TimerHandler, delay?: number, ...args: unknown[]) =>
      (delay === 900 ? 0 : original(handler, delay, ...args))) as typeof window.setTimeout;
  });
  const name = `离开前填写 ${randomUUID().slice(0, 8)}`;
  await orderName(page).fill(name);
  await sidebar(page).getByRole('link', { name: '我的工单', exact: true }).click();
  await expect(leaveDialog(page)).toContainText('本单已填写的内容将保存为本机草稿');
  await leaveDialog(page).getByRole('button', { name: '保存草稿并离开', exact: true }).click();
  await page.waitForURL((url) => url.pathname === '/orders');
  await page.goto('/orders/new');
  await expect(orderName(page)).toHaveValue(name);
  expect(errors).toEqual([]);
});

for (const [actor, entry] of [['sales', '/workbench'], ['owner', '/orders/new']] as const) {
  test(`${actor}: ${entry} 打样设计图上传期间不能从侧栏离开，完成后可以离开`, async ({ page }) => {
    const errors = await open(page, actor, entry);
    await page.getByRole('button', { name: '打样', exact: true }).click();
    if (actor === 'owner') await selectExternalSalesForAdminOrder(page);
    await page.getByRole('spinbutton', { name: '数量', exact: true }).fill('3');
    await page.getByLabel('收货地址', { exact: true }).fill('浙江省杭州市测试路三号');
    await page.getByLabel('收货人', { exact: true }).fill(`上传${randomUUID().slice(0, 8)}`);
    await page.getByLabel('手机号', { exact: true }).fill('13800000000');
    await page.getByLabel('收件省份').selectOption('浙江');
    await page.getByRole('button', { name: '核对费用', exact: true }).click();
    const save = page.getByRole('button', { name: '保存工单', exact: true });
    await expect(save).toBeEnabled({ timeout: 30_000 });
    await save.click();
    await serveDesignUploads(page);
    const transfers: Route[] = [];
    await page.route('https://design-upload.test/**', (route) => {
      if (route.request().method() === 'PUT') transfers.push(route);
      else void route.fallback();
    });
    await page.getByLabel('上传设计文件', { exact: true }).setInputFiles(await image('上传中.png'));
    await expect.poll(() => transfers.length).toBe(1);

    const orders = sidebar(page).getByRole('link', { name: actor === 'owner' ? '工单列表' : '我的工单', exact: true });
    await orders.click();
    await expect(leaveDialog(page)).toContainText('正在保存、上传或提交，完成后才能离开本页');
    await expect(leaveDialog(page).getByRole('button', { name: '离开页面', exact: true })).toBeDisabled();
    await leaveDialog(page).getByRole('button', { name: '继续编辑', exact: true }).click();
    await expect(page).toHaveURL(new RegExp(`${entry}$`));
    await transfers[0].fallback();
    await expect(page.getByRole('link', { name: '查看原图：上传中.png', exact: true })).toBeVisible();
    await orders.click();
    await page.waitForURL((url) => url.pathname === '/orders');
    expect(errors).toEqual([]);
  });
}

test('手机抽屉里的导航同样先确认，确认窗口在最上层可以操作', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  const errors = await open(page, 'sales', '/orders/new');
  await queueDesign(page, '手机待上传.png');
  for (const dark of [false, true]) {
    await page.evaluate((value) => document.documentElement.classList.toggle('dark', value), dark);
    await page.getByRole('button', { name: '打开/关闭侧边栏菜单' }).first().click();
    await sidebar(page).getByRole('link', { name: '我的工单', exact: true }).click();
    await expect(leaveDialog(page)).toContainText('本单 1 个未上传的设计文件将丢失');
    // 淡入动画可能还没开始，先等弹窗完全显示，再量对比度。
    await expect(leaveDialog(page)).toHaveCSS('opacity', '1');
    await page.evaluate(() => Promise.all(document.getAnimations().map((animation) => animation.finished.catch(() => undefined))));
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(375);
    expect((await new AxeBuilder({ page }).include('[role="alertdialog"]').analyze()).violations).toEqual([]);
    if (process.env.LOGS) await page.screenshot({ path: `${process.env.LOGS}/f139-mobile-${dark ? 'dark' : 'light'}.png` });
    await leaveDialog(page).getByRole('button', { name: '继续编辑', exact: true }).click();
    await expect(leaveDialog(page)).toHaveCount(0);
    await expect(page).toHaveURL(/\/orders\/new$/);
    if (await sidebar(page).isVisible()) await page.keyboard.press('Escape');
    await expect(sidebar(page)).toBeHidden();
  }
  await page.getByRole('button', { name: '打开/关闭侧边栏菜单' }).first().click();
  await sidebar(page).getByRole('link', { name: '我的工单', exact: true }).click();
  await leaveDialog(page).getByRole('button', { name: '放弃修改并离开', exact: true }).click();
  await page.waitForURL((url) => url.pathname === '/orders');
  await expect(sidebar(page)).toBeHidden();
  expect(errors).toEqual([]);
});

test('浏览器后退离开建单页前，先提示未上传的设计文件', async ({ page, browserName }) => {
  test.skip(browserName !== 'chromium', '只有 Chromium 能在地址变化前取消浏览器后退');
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await login(page, { from: '/orders', username: E2E_USERS.sales.username, password: E2E_PASSWORD });
  await sidebar(page).getByRole('link', { name: '新建工单', exact: true }).click();
  await page.waitForURL((url) => url.pathname === '/orders/new');
  await expect(orderName(page)).toBeEnabled();
  await queueDesign(page, '后退待上传.png');
  await orderName(page).click();
  await page.evaluate(() => history.back());
  await expect(leaveDialog(page)).toContainText('本单 1 个未上传的设计文件将丢失');
  await expect(page).toHaveURL(/\/orders\/new$/);
  await leaveDialog(page).getByRole('button', { name: '继续编辑', exact: true }).click();
  await expect(page.getByTitle('后退待上传.png').first()).toBeVisible();
  await orderName(page).click();
  await page.evaluate(() => history.back());
  await leaveDialog(page).getByRole('button', { name: '放弃修改并离开', exact: true }).click();
  await page.waitForURL((url) => url.pathname === '/orders');
  expect(errors).toEqual([]);
});

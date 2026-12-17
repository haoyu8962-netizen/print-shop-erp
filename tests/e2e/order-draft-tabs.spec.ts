import { randomUUID } from 'node:crypto';
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import sharp from 'sharp';
import { serveDesignUploads } from './_design-upload';
import { E2E_PASSWORD, E2E_USERS } from './global-setup';
import { login, selectExternalSalesForAdminOrder, withDb } from './_helpers';

type Actor = 'owner' | 'sales';
const CREATE_CALL = /^\[null,\{/;

const orders = (name: string) => withDb(async (db) => (await db.query<{ id: string; orderNo: string }>(
  'SELECT id,"orderNo" FROM "Order" WHERE "customName"=$1 ORDER BY "createdAt"', [name])).rows);
const nameField = (page: Page) => page.getByRole('textbox', { name: '工单名称', exact: true });
const tabs = (page: Page) => page.getByRole('navigation', { name: '待建工单' }).getByRole('button');

function watchErrors(page: Page) {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  return errors;
}

/** 等到本机草稿写入这段文字，说明自动保存已完成。 */
async function waitForStoredDraft(page: Page, text: string) {
  await expect.poll(() => page.evaluate((value) => Object.values(localStorage)
    .some((entry) => typeof entry === 'string' && entry.includes(value)), text)).toBe(true);
}

async function fillOrder(page: Page, actor: Actor, name: string) {
  await expect(nameField(page)).toBeEnabled();
  if (actor === 'owner') await selectExternalSalesForAdminOrder(page);
  await nameField(page).fill(name);
  await page.getByRole('textbox', { name: '收货地址', exact: true }).fill('张三 13800138000 广东省佛山市南海区测试路1号');
  await waitForStoredDraft(page, name);
}

async function openNew(context: BrowserContext) {
  const page = await context.newPage();
  await page.goto('/orders/new');
  return page;
}

async function restoreIfAsked(page: Page, actor: Actor) {
  if (actor === 'owner') await page.getByRole('button', { name: '恢复本地草稿', exact: true }).click();
}

/** 管理员保存草稿；外部销售只能创建并提交，需要先补设计图。 */
async function requestSave(page: Page, actor: Actor) {
  if (actor === 'owner') {
    await page.getByRole('button', { name: '保存草稿', exact: true }).click();
    return;
  }
  await page.locator('[data-slot="order-form-b"] input[type="file"]').first().setInputFiles({ name: 'design.png', mimeType: 'image/png',
    buffer: await sharp({ create: { width: 64, height: 64, channels: 3, background: 'white' } }).png().toBuffer() });
  await page.getByRole('button', { name: '创建并提交', exact: true }).click();
  const review = page.getByRole('dialog');
  await expect(review.getByText('提交前复核', { exact: true })).toBeVisible({ timeout: 30_000 });
  await review.getByRole('button', { name: /^(确认提交并申请核价|确认无误，提交)$/ }).click();
}

async function saveOrder(page: Page, actor: Actor) {
  if (actor === 'sales') await serveDesignUploads(page);
  await requestSave(page, actor);
  if (actor === 'owner') await page.waitForURL(/\/orders\/(?!new\b)[a-z0-9]+$/, { timeout: 45_000 });
  else await expect(page.getByRole('button', { name: '再建一单', exact: true })).toBeVisible({ timeout: 45_000 });
}

/** 建单已写入数据库，但浏览器没有收到结果。 */
async function loseCreateResponse(page: Page) {
  let lost = false;
  await page.route((url) => url.pathname === '/orders/new', async (route) => {
    const request = route.request();
    if (lost || request.method() !== 'POST' || !CREATE_CALL.test(request.postData() ?? '')) return route.fallback();
    lost = true;
    await route.fetch();
    return route.abort('connectionreset');
  });
}

async function checkLayout(page: Page, region: string) {
  for (const viewport of [{ width: 375, height: 667 }, { width: 1280, height: 800 }]) {
    await page.setViewportSize(viewport);
    for (const dark of [false, true]) {
      await page.evaluate((value) => document.documentElement.classList.toggle('dark', value), dark);
      await expect.poll(() => page.evaluate(() => document.getAnimations().length)).toBe(0);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
      expect((await new AxeBuilder({ page }).include(region).analyze()).violations).toEqual([]);
    }
  }
}

for (const actor of ['owner', 'sales'] as const) {
  test(`${actor}: 建单结果中断后在新标签页恢复草稿，仍只有一张工单`, async ({ page, context }) => {
    test.setTimeout(120_000);
    const name = `结果中断 ${randomUUID()}`;
    await login(page, { username: E2E_USERS[actor].username, password: E2E_PASSWORD, from: '/orders/new' });
    await fillOrder(page, actor, name);
    await loseCreateResponse(page);
    await requestSave(page, actor);
    await expect.poll(async () => (await orders(name)).length, { timeout: 30_000 }).toBe(1);
    await expect(page.locator('form[aria-busy]')).toHaveAttribute('aria-busy', 'false');
    const [order] = await orders(name);
    await page.close();

    const next = await openNew(context);
    const errors = watchErrors(next);
    await expect(next.getByRole('heading', { name: '工单已保存，请继续完善' })).toBeVisible();
    await expect(next.getByText(order.orderNo, { exact: true })).toBeVisible();
    await expect(next.getByRole('link', { name: '查看工单', exact: true })).toHaveAttribute('href', `/orders/${order.id}`);
    await checkLayout(next, 'main');
    expect(await orders(name)).toHaveLength(1);

    // 明确选择另建时才换用新的编号，原工单保持不变。
    await next.getByRole('button', { name: '用本机草稿另建工单', exact: true }).click();
    await restoreIfAsked(next, actor);
    await expect(nameField(next)).toHaveValue(name);
    await saveOrder(next, actor);
    const all = await orders(name);
    expect(all).toHaveLength(2);
    expect(all[0]).toEqual(order);
    expect(errors).toEqual([]);
  });

  test(`${actor}: 一个标签页保存工单后，另一标签页的草稿仍可恢复和保存`, async ({ page, context }) => {
    test.setTimeout(120_000);
    const first = `甲 ${randomUUID()}`;
    const second = `乙 ${randomUUID()}`;
    await login(page, { username: E2E_USERS[actor].username, password: E2E_PASSWORD, from: '/orders/new' });
    await expect(nameField(page)).toBeEnabled();
    const other = await openNew(context);
    const errors = watchErrors(other);
    await fillOrder(page, actor, first);
    await fillOrder(other, actor, second);
    await saveOrder(page, actor);

    await waitForStoredDraft(other, second);
    await other.reload();
    await restoreIfAsked(other, actor);
    await expect(nameField(other)).toHaveValue(second);
    await saveOrder(other, actor);
    expect(await orders(first)).toHaveLength(1);
    expect(await orders(second)).toHaveLength(1);
    expect(errors).toEqual([]);
  });

  test(`${actor}: 关闭标签页后，批量建单的每张草稿都能恢复`, async ({ page, context }) => {
    test.setTimeout(120_000);
    const first = `批量甲 ${randomUUID()}`;
    const second = `批量乙 ${randomUUID()}`;
    const third = `批量丙 ${randomUUID()}`;
    await login(page, { username: E2E_USERS[actor].username, password: E2E_PASSWORD, from: '/orders/new' });
    await fillOrder(page, actor, first);
    for (const name of [second, third]) {
      await page.getByRole('button', { name: '＋ 添加工单', exact: true }).click();
      await expect(nameField(page)).toHaveValue('');
      await fillOrder(page, actor, name);
    }
    // 移除的草稿不再恢复。
    await page.getByRole('button', { name: '工单 2', exact: true }).click();
    await expect(nameField(page)).toHaveValue(second);
    await page.getByRole('button', { name: '移除当前工单', exact: true }).click();
    await expect(tabs(page)).toHaveCount(2);
    await page.close();

    const next = await openNew(context);
    const errors = watchErrors(next);
    await expect(tabs(next)).toHaveText(['工单 1', '工单 2']);
    await restoreIfAsked(next, actor);
    await expect(nameField(next)).toHaveValue(first);
    await tabs(next).nth(1).click();
    await restoreIfAsked(next, actor);
    await expect(nameField(next)).toHaveValue(third);

    // 已完成的草稿同样不再恢复。
    if (actor === 'sales') await serveDesignUploads(next);
    await requestSave(next, actor);
    await expect(next.getByRole('button', { name: '工单 2 · 已完成', exact: true })).toBeVisible({ timeout: 45_000 });
    await next.close();
    const last = await openNew(context);
    await expect(tabs(last)).toHaveText(['工单 1']);
    await restoreIfAsked(last, actor);
    await expect(nameField(last)).toHaveValue(first);
    expect(await orders(third)).toHaveLength(1);
    expect(await orders(first)).toEqual([]);
    expect(await orders(second)).toEqual([]);
    expect(errors).toEqual([]);
  });

  test(`${actor}: 打开过建单页的标签页再次新建时，也能恢复其他标签页留下的草稿`, async ({ page, context }) => {
    test.setTimeout(120_000);
    const first = `先关甲 ${randomUUID()}`;
    const second = `后关乙 ${randomUUID()}`;
    const errors = watchErrors(page);
    const reopen = async () => {
      await page.goto('/orders');
      await expect(page.getByRole('navigation', { name: '待建工单' })).toHaveCount(0);
      await page.goto('/orders/new');
    };
    await login(page, { username: E2E_USERS[actor].username, password: E2E_PASSWORD, from: '/orders/new' });
    await expect(nameField(page)).toHaveValue('');
    await page.goto('/orders');

    const other = await openNew(context);
    await fillOrder(other, actor, first);
    await other.close();
    await reopen();
    await restoreIfAsked(page, actor);
    await expect(nameField(page)).toHaveValue(first);
    await expect(tabs(page)).toHaveText(['工单 1']);

    // 本标签页已有未完成的草稿时，其他草稿接在后面。
    const another = await openNew(context);
    await expect(nameField(another)).toHaveValue('');
    await fillOrder(another, actor, second);
    await another.close();
    await reopen();
    await expect(tabs(page)).toHaveText(['工单 1', '工单 2']);
    await restoreIfAsked(page, actor);
    await expect(nameField(page)).toHaveValue(first);
    await tabs(page).nth(1).click();
    await restoreIfAsked(page, actor);
    await expect(nameField(page)).toHaveValue(second);
    if (actor === 'sales') await serveDesignUploads(page);
    await requestSave(page, actor);
    await expect(page.getByRole('button', { name: '工单 2 · 已完成', exact: true })).toBeVisible({ timeout: 45_000 });
    expect(await orders(second)).toHaveLength(1);
    expect(await orders(first)).toEqual([]);
    expect(errors).toEqual([]);
  });
}

/** 复制标签页会带上同一份会话记录，两个标签页编辑同一份草稿。 */
async function duplicateTab(page: Page, context: BrowserContext, name: string) {
  const session = await page.evaluate(() => Object.entries(sessionStorage));
  const copy = await context.newPage();
  await copy.addInitScript((entries) => {
    if (sessionStorage.length > 0) return;
    for (const [key, value] of entries) sessionStorage.setItem(key, value);
  }, session);
  await copy.goto('/orders/new');
  await restoreIfAsked(copy, 'owner');
  await expect(nameField(copy)).toHaveValue(name);
  return copy;
}

test('两个标签页编辑同一份草稿时提示冲突，两边内容都能保留', async ({ page, context }) => {
  test.setTimeout(120_000);
  const name = `同一草稿 ${randomUUID()}`;
  await login(page, { username: E2E_USERS.owner.username, password: E2E_PASSWORD, from: '/orders/new' });
  await fillOrder(page, 'owner', name);
  const copy = await duplicateTab(page, context, name);
  const errors = watchErrors(copy);

  await nameField(page).fill(`${name} 原页`);
  await waitForStoredDraft(page, `${name} 原页`);
  await nameField(copy).fill(`${name} 副本`);
  const conflict = copy.getByRole('alert').filter({ hasText: '这份草稿已在其他标签页修改' });
  await expect(conflict).toBeVisible();
  await checkLayout(copy, 'main');
  // 冲突未处理时不能用旧内容建单。
  await requestSave(copy, 'owner');
  await expect(conflict).toBeVisible();
  await expect(nameField(copy)).toHaveValue(`${name} 副本`);
  await waitForStoredDraft(copy, `${name} 原页`);
  expect(await orders(`${name} 副本`)).toEqual([]);

  await conflict.getByRole('button', { name: '另存为新草稿', exact: true }).click();
  await expect(conflict).toHaveCount(0);
  await expect(nameField(copy)).toHaveValue(`${name} 副本`);
  await waitForStoredDraft(copy, `${name} 副本`);
  await waitForStoredDraft(copy, `${name} 原页`);
  await saveOrder(copy, 'owner');
  await saveOrder(page, 'owner');
  expect(await orders(`${name} 副本`)).toHaveLength(1);
  expect(await orders(`${name} 原页`)).toHaveLength(1);
  expect(await orders(name)).toEqual([]);
  expect(errors).toEqual([]);
});

test('冲突时可以改用另一标签页保存的内容；对方已建单时只能另存', async ({ page, context }) => {
  test.setTimeout(120_000);
  const name = `载入草稿 ${randomUUID()}`;
  await login(page, { username: E2E_USERS.owner.username, password: E2E_PASSWORD, from: '/orders/new' });
  await fillOrder(page, 'owner', name);
  const copy = await duplicateTab(page, context, name);
  await nameField(page).fill(`${name} 原页`);
  await waitForStoredDraft(page, `${name} 原页`);
  await nameField(copy).fill(`${name} 副本`);
  const changed = copy.getByRole('alert').filter({ hasText: '这份草稿已在其他标签页修改' });
  await changed.getByRole('button', { name: '载入已保存的草稿', exact: true }).click();
  await expect(changed).toHaveCount(0);
  await expect(nameField(copy)).toHaveValue(`${name} 原页`);

  await saveOrder(page, 'owner');
  await nameField(copy).fill(`${name} 续写`);
  const removed = copy.getByRole('alert').filter({ hasText: '这份草稿已在其他标签页保存为工单或移除' });
  await expect(removed).toBeVisible();
  await expect(removed.getByRole('button', { name: '载入已保存的草稿', exact: true })).toHaveCount(0);
  await removed.getByRole('button', { name: '另存为新草稿', exact: true }).click();
  await waitForStoredDraft(copy, `${name} 续写`);
  expect(await orders(`${name} 原页`)).toHaveLength(1);
});

test('原标签页仍在填写时，新标签页从空白工单开始', async ({ page, context }) => {
  const name = `正在填写 ${randomUUID()}`;
  await login(page, { username: E2E_USERS.sales.username, password: E2E_PASSWORD, from: '/orders/new' });
  await fillOrder(page, 'sales', name);
  const other = await openNew(context);
  await expect(nameField(other)).toBeEnabled();
  await expect(nameField(other)).toHaveValue('');
  await other.close();
  await page.close();
  const next = await openNew(context);
  await expect(nameField(next)).toHaveValue(name);
});

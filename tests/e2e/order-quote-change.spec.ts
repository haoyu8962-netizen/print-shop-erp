import { randomUUID } from 'node:crypto';
import AxeBuilder from '@axe-core/playwright';
import sharp from 'sharp';
import { test, expect, type Locator, type Page } from '@playwright/test';
import { fulfillAction, serveDesignUploads } from './_design-upload';
import { E2E_PASSWORD, E2E_USERS } from './global-setup';
import { login, selectExternalSalesForAdminOrder, withDb } from './_helpers';

type Quote = {
  items: Array<{ suggestedSubtotal: string | null; components: Array<{ amount: string }> }>;
  packaging: { suggestedTotal: string | null };
  knownTotal: string;
  total: string | null;
  quoteToken: string;
};

const OLD_PRICE = '1.11';
const orders = (name: string) => withDb(async (db) => (await db.query<{
  id: string; status: string; quotedFee: string | null; totalAmount: string | null; processing: string | null;
}>(`SELECT id,status::text,"quotedFee"::text,"totalAmount"::text,
      (SELECT SUM(i.subtotal)::text FROM "OrderItem" i WHERE i."orderId"=o.id) AS processing
    FROM "Order" o WHERE "customName"=$1`, [name])).rows);

/** 建单页的自动报价换成调价前的款式金额和凭证；建单、提交和提交时的核价仍由真实服务处理。 */
async function serveOldPreview(page: Page) {
  await page.route((url) => url.pathname === '/orders/new', async (route) => {
    const body = route.request().method() === 'POST' ? route.request().postData() ?? '' : '';
    if (!body.startsWith('[{"factsKey"')) return route.fallback();
    const response = await (await route.fetch()).text();
    const line = response.split('\n').find((entry) => entry.includes('"status":"success"'));
    if (!line) throw new Error(`自动报价没有成功：${response.slice(0, 500)}`);
    const result = JSON.parse(line.slice(line.indexOf(':') + 1)) as { status: string; quote: Quote };
    const { quote } = result;
    const current = Number(quote.items[0].suggestedSubtotal);
    expect(current).toBeGreaterThan(Number(OLD_PRICE));
    const total = (Number(quote.knownTotal) - current + Number(OLD_PRICE)).toFixed(2);
    quote.items[0].suggestedSubtotal = OLD_PRICE;
    quote.items[0].components = [];
    quote.knownTotal = total;
    if (quote.total !== null) quote.total = total;
    quote.quoteToken = `create-order-quote-v2:${'0'.repeat(64)}`;
    return fulfillAction(route, result);
  });
}

async function openReview(page: Page, actor: 'owner' | 'sales', name: string, changeItems?: (form: Locator) => Promise<void>) {
  await login(page, { username: E2E_USERS[actor].username, password: E2E_PASSWORD, from: '/orders/new' });
  if (actor === 'owner') await selectExternalSalesForAdminOrder(page);
  const form = page.locator('[data-slot="order-form-b"]');
  await form.getByRole('textbox', { name: '工单名称', exact: true }).fill(name);
  await form.getByRole('spinbutton', { name: '数量', exact: true }).fill('1000');
  await changeItems?.(form);
  await form.getByRole('textbox', { name: '收货地址', exact: true }).fill('张三 13800138000 广东省佛山市南海区测试路1号');
  await form.locator('input[type="file"]').first().setInputFiles({ name: 'design.png', mimeType: 'image/png',
    buffer: await sharp({ create: { width: 64, height: 64, channels: 3, background: 'white' } }).png().toBuffer() });
  await page.getByRole('button', { name: '创建并提交', exact: true }).click();
  const review = page.getByRole('dialog');
  await expect(review.getByText('提交前复核', { exact: true })).toBeVisible({ timeout: 30_000 });
  return review;
}

for (const removal of ['删除前一个设计款', '移除前一个规格'] as const) {
  test(`${removal}后价格没有变化，提交时不再要求确认最新报价`, async ({ page }) => {
    test.setTimeout(120_000);
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    const name = `删除后提交 ${randomUUID()}`;
    await serveDesignUploads(page);
    const review = await openReview(page, 'sales', name, async (form) => {
      const designs = removal === '删除前一个设计款';
      await form.getByRole('button', { name: designs ? '＋ 添加设计款' : '＋ 添加规格', exact: true }).click();
      const tabs = form.getByRole('tablist', { name: designs ? '设计款' : '规格明细', exact: true }).getByRole('tab');
      await expect(tabs).toHaveCount(2);
      await form.getByRole('spinbutton', { name: '数量', exact: true }).fill('2000');
      await tabs.first().click();
      await expect(form.getByRole('spinbutton', { name: '数量', exact: true })).toHaveValue('1000');
      await form.getByRole('button', { name: designs ? '删除设计款' : '移除当前规格', exact: true }).click();
      await expect(form.getByRole('spinbutton', { name: '数量', exact: true })).toHaveValue('2000');
    });
    const shown = await fees(review);
    await review.getByRole('button', { name: '确认无误，提交', exact: true }).click();
    const done = page.getByRole('button', { name: '再建一单', exact: true });
    const confirm = review.getByRole('button', { name: '确认最新报价并提交', exact: true });
    await expect(done.or(confirm)).toBeVisible({ timeout: 45_000 });
    await expect(confirm).toHaveCount(0);
    const [saved, ...others] = await orders(name);
    expect(others).toEqual([]);
    expect(saved.status).not.toBe('DRAFT');
    expect(cents(saved.quotedFee!)).toBe(cents(shown.total));
    expect((await withDb((db) => db.query(
      'SELECT fig,sequence,quantity FROM "OrderItem" WHERE "orderId"=$1', [saved.id]))).rows)
      .toEqual([{ fig: 2, sequence: 1, quantity: 2000 }]);
    expect(errors).toEqual([]);
  });
}

const cents = (text: string) => Math.round(Number(text.replace(/[^\d.-]/g, '')) * 100);

/** 费用明细中的各项收费（不含款式下方的组成行）与合计。 */
async function fees(review: Locator) {
  const rows = await review.getByRole('region', { name: '费用复核', exact: true }).locator('dl > div').evaluateAll((elements) => elements
    .filter((element) => !element.classList.contains('text-xs'))
    .map((element) => element.querySelector('dd')?.querySelector('span')?.textContent ?? ''));
  const total = await review.locator('strong').filter({ hasText: '¥' }).last().innerText();
  return { item: rows[0], sum: rows.reduce((value, row) => value + cents(row), 0), total };
}

for (const actor of ['owner', 'sales'] as const) {
  test(`${actor}: 提交时价格变化，复核窗口的明细和合计一起更新，确认后按显示的金额提交`, async ({ page }) => {
    test.setTimeout(120_000);
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    const name = `提交改价 ${randomUUID()}`;
    await serveDesignUploads(page);
    await serveOldPreview(page);
    const review = await openReview(page, actor, name);
    const before = await fees(review);
    expect(cents(before.item)).toBe(cents(OLD_PRICE));
    expect(before.sum).toBe(cents(before.total));

    await review.getByRole('button', { name: '确认无误，提交', exact: true }).click();
    const confirm = review.getByRole('button', { name: '确认最新报价并提交', exact: true });
    await expect(confirm).toBeEnabled({ timeout: 45_000 });
    await expect(review.getByRole('alert')).toContainText('请复核最新金额后再次提交');
    const [draft] = await orders(name);
    expect(draft.status).toBe('DRAFT');
    const after = await fees(review);
    expect(cents(after.item)).not.toBe(cents(OLD_PRICE));
    expect(after.sum).toBe(cents(after.total));

    for (const width of [375, 1280]) for (const colorScheme of ['light', 'dark'] as const) {
      await page.setViewportSize({ width, height: 800 });
      await page.emulateMedia({ colorScheme });
      await page.evaluate((scheme) => document.documentElement.classList.toggle('dark', scheme === 'dark'), colorScheme);
      await expect.poll(() => page.evaluate(() => document.getAnimations().length)).toBe(0);
      expect(await review.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
      expect((await new AxeBuilder({ page }).include('[role="dialog"]').analyze()).violations).toEqual([]);
    }

    await confirm.click();
    await expect(page.getByRole('button', { name: '再建一单', exact: true })).toBeVisible({ timeout: 45_000 });
    const [saved, ...others] = await orders(name);
    expect(others).toEqual([]);
    expect(saved).toMatchObject({ id: draft.id });
    expect(saved.status).not.toBe('DRAFT');
    expect(cents(saved.quotedFee!)).toBe(cents(after.total));
    expect(cents(saved.totalAmount!)).toBe(cents(after.total));
    expect(cents(saved.processing!)).toBe(cents(after.item));
    expect(errors).toEqual([]);
  });
}

test('不接受新价格时可以退出复核，工单保持草稿', async ({ page }) => {
  test.setTimeout(120_000);
  const name = `不接受改价 ${randomUUID()}`;
  await serveDesignUploads(page);
  await serveOldPreview(page);
  const review = await openReview(page, 'sales', name);
  await review.getByRole('button', { name: '确认无误，提交', exact: true }).click();
  await expect(review.getByRole('button', { name: '确认最新报价并提交', exact: true })).toBeEnabled({ timeout: 45_000 });
  await review.getByRole('button', { name: '返回', exact: true }).click();
  await expect(review).toHaveCount(0);
  const created = page.getByRole('region', { name: '工单草稿已创建', exact: true });
  await expect(created.getByRole('alert')).toContainText('请复核最新金额后再次提交');
  const [draft] = await orders(name);
  expect(draft).toMatchObject({ status: 'DRAFT', quotedFee: null });

  // 重新打开仍显示最新费用；也可以打开工单处理。
  await created.getByRole('button', { name: '继续完成', exact: true }).click();
  const latest = await fees(review);
  expect(cents(latest.item)).not.toBe(cents(OLD_PRICE));
  expect(latest.sum).toBe(cents(latest.total));
  await review.getByRole('link', { name: '打开工单', exact: true }).click();
  await page.waitForURL(`**/orders/${draft.id}`);
  expect((await orders(name))[0].status).toBe('DRAFT');
});

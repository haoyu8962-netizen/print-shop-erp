import { randomUUID } from 'node:crypto';
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import {
  E2E_PASSWORD,
  E2E_USERS,
  login,
  selectExternalSalesForAdminOrder,
  submitDraftOrderAndWait,
  withDb,
} from './_helpers';

const UNLISTED_PAPER = '180g红卡';
const OUT_OF_STOCK_PAPER = '230g红卡';

async function setPapersAvailable(available: boolean) {
  await withDb(async (db) => {
    await db.query(`UPDATE "Material" SET "isActive"=$1 WHERE category='PAPER' AND name=$2`, [available, UNLISTED_PAPER]);
    await db.query(`UPDATE "Material" SET "outOfStock"=$1 WHERE category='PAPER' AND name=$2`, [!available, OUT_OF_STOCK_PAPER]);
  });
}

async function openCustomOrder(page: Page, name: string, paper: string) {
  await login(page, { username: E2E_USERS.owner.username, password: E2E_PASSWORD, from: '/orders/new' });
  await selectExternalSalesForAdminOrder(page);
  const form = page.locator('[data-slot="order-form-b"]');
  await form.getByRole('textbox', { name: '工单名称', exact: true }).fill(name);
  await form.getByRole('textbox', { name: '收货地址', exact: true }).fill('张三 13800138000 广东省佛山市南海区测试路1号');
  await page.getByLabel('承诺交期', { exact: true }).fill('2099-01-01');
  await form.getByRole('group', { name: '工单类型', exact: true }).getByRole('button', { name: '专版烫金', exact: true }).click();
  await form.getByRole('group', { name: '纸张材质', exact: true }).getByRole('button', { name: paper, exact: true }).click();
  const weights = form.getByRole('group', { name: '克重', exact: true });
  const manual = form.getByRole('spinbutton', { name: '手动输入克重', exact: true });
  await expect(weights.getByRole('button', { pressed: true })).toHaveCount(1);
  return { form, weights, manual };
}

test.afterEach(() => setPapersAvailable(true));

test('管理员为多规格专版手填目录外克重，保留输入值并转人工核价', async ({ page }) => {
  test.setTimeout(150_000);
  const name = `手填克重 ${randomUUID()}`;
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const { form, weights, manual } = await openCustomOrder(page, name, '艳红珠光纸');
  await form.getByRole('button', { name: '＋ 添加规格', exact: true }).click();
  await form.getByRole('group', { name: '规格', exact: true }).getByRole('button', { name: '中号封', exact: true }).click();

  await manual.click();
  await manual.pressSequentially('175');
  await expect(manual).toHaveValue('175');
  await expect(weights.getByRole('button', { pressed: true })).toHaveCount(0);
  await manual.blur();
  await expect(manual).toHaveValue('175');
  await expect(form.getByRole('button', { name: '艳红珠光纸', exact: true })).toHaveAttribute('aria-pressed', 'true');

  // 手填克重由设计款的全部规格共用，调整其他参数后仍保留。
  await form.getByRole('button', { name: '红金', exact: true }).click();
  await form.getByRole('tablist', { name: '规格明细' }).getByRole('tab').first().click();
  await expect(manual).toHaveValue('175');
  const rail = page.locator('[data-slot="order-form-rail"]');
  await expect(rail).toContainText(/第 1 款：手动输入克重需人工核价.*第 2 款：手动输入克重需人工核价/, { timeout: 30_000 });

  // 恢复草稿后仍是手填克重，不按停用处理。
  await expect.poll(() => page.evaluate((text) => Object.values(localStorage)
    .some((value) => typeof value === 'string' && value.includes(text) && value.split('"paperWeightGsm":175').length === 3), name)).toBe(true);
  await page.reload();
  await page.getByRole('button', { name: '恢复本地草稿', exact: true }).click();
  await expect(manual).toHaveValue('175');
  await expect(page.getByRole('status', { name: /^第 \d+ 款：/ })).toHaveCount(0);

  const save = page.getByRole('button', { name: '保存草稿', exact: true });
  await expect(save).toBeEnabled({ timeout: 30_000 });
  await save.click();
  await page.waitForURL(/\/orders\/(?!new\b)[a-z0-9]+$/, { timeout: 45_000 });
  const orderId = new URL(page.url()).pathname.split('/')[2]!;
  await withDb((db) => db.query(
    `INSERT INTO "OrderItemDesign" (id,"orderItemId","fileType","fileUrl","fileName","fileSize","uploadedBy")
     SELECT i.id || '-design',i.id,'IMAGE',$2,'design.png',68,o."createdById"
     FROM "OrderItem" i JOIN "Order" o ON o.id=i."orderId" WHERE o.id=$1`,
    [orderId, 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aMioAAAAASUVORK5CYII='],
  ));
  await page.reload();
  await submitDraftOrderAndWait(page);
  const saved = await withDb(async (db) => (await db.query(
    `SELECT i."paperType",i."paperWeightGsm",i.specification,i."quoteDisposition",i.subtotal::text,o."pricingStatus"
     FROM "OrderItem" i JOIN "Order" o ON o.id=i."orderId" WHERE o.id=$1 ORDER BY i.fig`, [orderId])).rows);
  expect(saved).toEqual(['大号封90×165', '中号封80×115'].map((specification) => ({
    paperType: '175g珠光艳闪', paperWeightGsm: 175, specification,
    quoteDisposition: 'MANUAL_PRICING_REQUIRED', subtotal: '0.00', pricingStatus: 'PENDING_ADMIN_CONFIRMATION',
  })));
  expect(errors).toEqual([]);
});

test('手填克重不能使用时说明原因，填写目录内克重等同于选中该克重', async ({ page }) => {
  test.setTimeout(150_000);
  await setPapersAvailable(false);
  const { form, weights, manual } = await openCustomOrder(page, `手填克重原因 ${randomUUID()}`, '红卡纸');
  const listed = weights.getByRole('button', { name: '160g', exact: true });
  await expect(listed).toHaveAttribute('aria-pressed', 'true');

  for (const [weight, reason] of [['180', /180g红卡 已停用或缺货/], ['120', /120g 纸张已停用，请选择其他克重/]] as const) {
    await manual.fill(weight);
    await expect(page.locator('[data-slot="order-form-errors"]').getByRole('button')).toHaveText(reason, { timeout: 30_000 });
    await expect(manual).toHaveValue(weight);
  }
  await manual.fill('2001');
  await expect(weights).toHaveAccessibleDescription('纸张克重不能超过 2000g');
  await expect(manual).toHaveAttribute('aria-invalid', 'true');
  const viewport = page.viewportSize()!;
  for (const [width, height] of [[375, 667], [1280, 800]]) {
    await page.setViewportSize({ width, height });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    expect((await manual.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    const { violations } = await new AxeBuilder({ page }).include('section[aria-label="材料"]')
      .withTags(['wcag2a', 'wcag2aa', 'wcag21aa']).analyze();
    expect(violations).toEqual([]);
    await form.getByRole('region', { name: '材料', exact: true })
      .screenshot({ path: test.info().outputPath(`manual-weight-${width}.png`) });
  }
  await page.setViewportSize(viewport);

  // 清空后回到输入前的克重。
  await manual.fill('');
  await expect(listed).toHaveAttribute('aria-pressed', 'true');
  await expect(weights).toHaveAccessibleDescription('');
  // 缺货的目录克重不会被替换，也不会当作手填克重。
  const outOfStock = page.getByRole('status', { name: '第 1 款：红卡纸 230g 已停用或缺货，请重新选择克重', exact: true });
  await manual.fill('230');
  await expect(outOfStock).toBeVisible();
  await manual.fill('160');
  await expect(listed).toHaveAttribute('aria-pressed', 'true');
  await manual.blur();
  await expect(manual).toHaveValue('');
  await expect(outOfStock).toHaveCount(0);
});

test('外部销售建单不提供手填克重', async ({ page }) => {
  await login(page, { username: E2E_USERS.sales.username, password: E2E_PASSWORD, from: '/orders/new' });
  const form = page.locator('[data-slot="order-form-b"]');
  await form.getByRole('group', { name: '工单类型', exact: true }).getByRole('button', { name: '专版烫金', exact: true }).click();
  await expect(form.getByRole('group', { name: '克重', exact: true }).getByRole('button', { pressed: true })).toHaveCount(1);
  await expect(form.getByRole('spinbutton', { name: '手动输入克重', exact: true })).toHaveCount(0);
});

import { randomUUID } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import { addDesignToOrder, createStandardDraftFromPage } from './_order-draft';
import { E2E_PASSWORD, E2E_USERS, login, submitDraftOrderAndWait, withDb } from './_helpers';
import { expectReadableAcrossThemes } from './_viewport-themes';

const facts = (id: string) => withDb(async db => (await db.query<{
  priceRevision: number; total: string; unitPrice: string; snapshot: Record<string, unknown> | null;
}>(`SELECT o."priceRevision", o."totalAmount"::text AS total, i."unitPrice"::text, i."pricingSnapshot" AS snapshot
    FROM "Order" o JOIN "OrderItem" i ON i."orderId"=o.id WHERE o.id=$1`, [id])).rows[0]!);

async function openPricingTools(page: Page) {
  const pricing = page.locator('#detail-pricing-tools');
  if (await pricing.getAttribute('open') === null) await pricing.locator(':scope > summary').click();
  await expect(pricing).toHaveAttribute('open', '');
}

const materialPrices = (id: string) => withDb(async db => (await db.query<{ sequence: number; unitPrice: string | null }>(
  `SELECT sequence, "pricingSnapshot"->'blankMaterialConfirmation'->>'unitPrice' AS "unitPrice"
     FROM "OrderItem" WHERE "orderId"=$1 ORDER BY sequence`, [id])).rows);

/** 确认一行材料单价，并等页面换成新的价格修订后再返回。 */
async function confirmMaterialRow(page: Page, id: string, row: number, reason: string) {
  const before = await withDb(async db => (await db.query<{ priceRevision: number }>(
    'SELECT "priceRevision" FROM "Order" WHERE id=$1', [id])).rows[0]!.priceRevision);
  const material = page.getByRole('main').locator('summary:visible').filter({ hasText: /^历史材料单价/ }).locator('..');
  await material.getByRole('button', { name: '确认材料单价', exact: true }).nth(row).click();
  const dialog = page.getByRole('alertdialog', { name: '确认材料单价', exact: true });
  await dialog.getByRole('textbox', { name: '定价依据' }).fill(reason);
  await dialog.getByRole('button', { name: '确认材料单价', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.locator('#pricing-review').getByText(`第 ${before + 1} 版`, { exact: true })).toBeVisible({ timeout: 30_000 });
}

test('确认一款历史材料单价后，其他款式已填写的单价仍保留', async ({ page, browser }) => {
  test.setTimeout(240_000);
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await login(page, { username: E2E_USERS.sales.username, password: E2E_PASSWORD, from: '/orders/new' });
  const id = await createStandardDraftFromPage(page, `历史两款 ${randomUUID().slice(0, 8)}`, 1000);
  await addDesignToOrder(id);
  await page.goto(`/orders/${id}`);
  await submitDraftOrderAndWait(page);
  // 早期工单的两款空白封都没有计价快照。
  await withDb(async db => {
    await db.query('UPDATE "OrderItem" SET "pricingSnapshot"=NULL, "suggestedSubtotal"=NULL WHERE "orderId"=$1', [id]);
    await db.query(`INSERT INTO "OrderItem" SELECT (jsonb_populate_record(NULL::"OrderItem",
        to_jsonb(i) || jsonb_build_object('id', i.id || '-second', 'sequence', 2, 'fig', i.fig + 1))).*
      FROM "OrderItem" i WHERE i."orderId"=$1 AND i.sequence=1`, [id]);
  });
  expect(await materialPrices(id)).toEqual([{ sequence: 1, unitPrice: null }, { sequence: 2, unitPrice: null }]);

  const context = await browser.newContext({ baseURL: test.info().project.use.baseURL });
  try {
    const admin = await context.newPage();
    admin.on('pageerror', error => errors.push(error.message));
    await login(admin, { username: E2E_USERS.owner.username, password: E2E_PASSWORD, from: `/orders/${id}` });
    await openPricingTools(admin);
    const summary = admin.getByRole('main').locator('summary:visible').filter({ hasText: /^历史材料单价/ });
    await summary.click();
    const material = summary.locator('..');
    const inputs = material.getByRole('textbox');
    await expect(inputs).toHaveCount(2);
    await inputs.nth(0).fill('0.1234');
    await inputs.nth(1).fill('0.2345');
    await confirmMaterialRow(admin, id, 0, '采购单核实');
    await expect.poll(() => materialPrices(id)).toEqual([{ sequence: 1, unitPrice: '0.1234' }, { sequence: 2, unitPrice: null }]);
    await expect(admin.locator('#detail-pricing-tools').getByRole('status').filter({ hasText: '材料单价已确认' })).toBeVisible();
    await expect(inputs.nth(1)).toHaveValue('0.2345');
    await expect(inputs.nth(0)).toHaveValue('0.1234');
    await expect(material).toHaveAttribute('open', '');

    await expectReadableAcrossThemes(admin, '#detail-pricing-tools', 'historical-material-kept');

    // 接着确认第二款，两款都按各自填写的单价保存。
    await confirmMaterialRow(admin, id, 1, '供应商报价');
    await expect.poll(() => materialPrices(id)).toEqual([{ sequence: 1, unitPrice: '0.1234' }, { sequence: 2, unitPrice: '0.2345' }]);
    await expect(inputs.nth(0)).toHaveValue('0.1234');
    await expect(inputs.nth(1)).toHaveValue('0.2345');
  } finally { await context.close(); }
  expect(errors).toEqual([]);
});

test('没有计价快照的历史款式，管理员可以确认材料单价并修改加工单价', async ({ page, browser }) => {
  test.setTimeout(240_000);
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await login(page, { username: E2E_USERS.sales.username, password: E2E_PASSWORD, from: '/orders/new' });
  const id = await createStandardDraftFromPage(page, `历史款式 ${randomUUID().slice(0, 8)}`, 1000);
  await addDesignToOrder(id);
  await page.goto(`/orders/${id}`);
  await submitDraftOrderAndWait(page);
  // 早期款式没有建议价和计价快照，成交价仍保留在款式上。
  await withDb(db => db.query('UPDATE "OrderItem" SET "pricingSnapshot"=NULL, "suggestedSubtotal"=NULL WHERE "orderId"=$1', [id]));
  const before = await facts(id);
  expect(before.snapshot).toBeNull();

  const context = await browser.newContext({ baseURL: test.info().project.use.baseURL });
  try {
    const admin = await context.newPage();
    admin.on('pageerror', error => errors.push(error.message));
    await login(admin, { username: E2E_USERS.owner.username, password: E2E_PASSWORD, from: `/orders/${id}` });
    await openPricingTools(admin);
    const summary = admin.getByRole('main').locator('summary:visible').filter({ hasText: /^历史材料单价/ });
    await summary.click();
    const material = summary.locator('..');
    await material.getByRole('textbox').fill('0.1450');
    await material.getByRole('button', { name: '确认材料单价', exact: true }).click();
    const dialog = admin.getByRole('alertdialog', { name: '确认材料单价', exact: true });
    await dialog.getByRole('textbox', { name: '定价依据' }).fill('采购单核实');
    await dialog.getByRole('button', { name: '确认材料单价', exact: true }).click();
    const pricingTools = admin.locator('#detail-pricing-tools');
    // 页面换成新价格版本后，单价区保持展开并显示已确认的单价，结果仍要看得到。
    await expect(pricingTools.locator('#pricing-review').getByText(`第 ${before.priceRevision + 1} 版`, { exact: true })).toBeVisible({ timeout: 30_000 });
    await expect(material).toHaveAttribute('open', '');
    await expect(material.getByRole('textbox')).toHaveValue('0.1450');
    const materialResult = pricingTools.getByRole('status').filter({ hasText: '材料单价已确认' });
    await expect(materialResult).toBeInViewport();
    const confirmed = await facts(id);
    expect(confirmed).toMatchObject({ priceRevision: before.priceRevision + 1, total: before.total, unitPrice: before.unitPrice,
      snapshot: { complete: false, suggestedSubtotal: null, blankMaterialConfirmation: { unitPrice: '0.1450', reason: '采购单核实' } } });

    const openEditor = admin.getByRole('button', { name: '编辑全部收费', exact: true });
    await openEditor.click();
    // 开始下一项操作时收起上一次的结果。
    await expect(materialResult).toHaveCount(0);
    const editor = admin.locator('#admin-fee-editor');
    const unitPrice = editor.getByLabel('加工单价（元）', { exact: true });
    await expect(unitPrice).toHaveValue(before.unitPrice);
    const next = (Number(before.unitPrice) + 1).toFixed(4);
    await unitPrice.fill(next);
    await editor.getByLabel('定价依据').fill('客户协议价');
    await editor.getByRole('button', { name: '保存收费', exact: true }).click();
    await expect.poll(() => facts(id)).toMatchObject({ priceRevision: before.priceRevision + 2, unitPrice: next,
      snapshot: { status: 'ADMIN_CONFIRMED', complete: false, suggestedSubtotal: null, blankMaterialConfirmation: { unitPrice: '0.1450' } } });
    // 每个加价 1 元，1,000 个增加 1,000 元。
    const saved = await facts(id);
    expect(Number(saved.total) - Number(before.total)).toBeCloseTo(1000, 2);
    await expect(openEditor).toHaveAttribute('aria-expanded', 'false', { timeout: 30_000 });
    const feeResult = pricingTools.getByRole('status').filter({ hasText: '收费已保存，工单总额' });
    await expect(feeResult).toBeInViewport();
    expect((await feeResult.innerText()).replace(/[^\d.]/g, '')).toBe(saved.total);
    await expectReadableAcrossThemes(admin, '#pricing-review [data-slot="action-notice"]', 'fee-result');
    // 重新打开页面后不再显示上一次的结果。
    await admin.reload();
    await openPricingTools(admin);
    await expect(openEditor).toBeVisible();
    await expect(feeResult).toHaveCount(0);
  } finally { await context.close(); }
  expect(errors).toEqual([]);
});

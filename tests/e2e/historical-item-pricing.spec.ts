import { randomUUID } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import { addDesignToOrder, createStandardDraftFromPage } from './_order-draft';
import { E2E_PASSWORD, E2E_USERS, login, submitDraftOrderAndWait, withDb } from './_helpers';

const facts = (id: string) => withDb(async db => (await db.query<{
  priceRevision: number; total: string; unitPrice: string; snapshot: Record<string, unknown> | null;
}>(`SELECT o."priceRevision", o."totalAmount"::text AS total, i."unitPrice"::text, i."pricingSnapshot" AS snapshot
    FROM "Order" o JOIN "OrderItem" i ON i."orderId"=o.id WHERE o.id=$1`, [id])).rows[0]!);

async function openPricingTools(page: Page) {
  const pricing = page.locator('#detail-pricing-tools');
  if (await pricing.getAttribute('open') === null) await pricing.locator(':scope > summary').click();
  await expect(pricing).toHaveAttribute('open', '');
}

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
    await expect(material.getByRole('status')).toHaveText('材料单价已确认');
    const confirmed = await facts(id);
    expect(confirmed).toMatchObject({ priceRevision: before.priceRevision + 1, total: before.total, unitPrice: before.unitPrice,
      snapshot: { complete: false, suggestedSubtotal: null, blankMaterialConfirmation: { unitPrice: '0.1450', reason: '采购单核实' } } });

    await admin.goto(`/orders/${id}`);
    await openPricingTools(admin);
    await admin.getByRole('button', { name: '编辑全部收费', exact: true }).click();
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
    expect(Number((await facts(id)).total) - Number(before.total)).toBeCloseTo(1000, 2);
  } finally { await context.close(); }
  expect(errors).toEqual([]);
});

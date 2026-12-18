import { randomUUID } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import { E2E_PASSWORD, E2E_USERS, login, withDb } from './_helpers';
import { addDesignToOrder, createStandardDraftFromPage,saveSampleDraftFromPage } from './_order-draft';

const draftFacts = (id: string) => withDb(async db => (await db.query<{
  status: string; priceRevision: number; submitted: boolean; revisions: number; remark: string | null; operator: string | null;
}>(`SELECT o.status::text, o."priceRevision", o."submittedAt" IS NOT NULL AS submitted,
    (SELECT COUNT(*)::int FROM "OrderPricingRevision" r WHERE r."orderId"=o.id) AS revisions,
    l.remark, u.username AS operator
  FROM "Order" o LEFT JOIN "OrderLog" l ON l."orderId"=o.id AND l.action='STATUS_CHANGE' LEFT JOIN "User" u ON u.id=l."operatorId"
  WHERE o.id=$1`, [id])).rows[0]!);

async function cancelFromDetail(page: Page, id: string) {
  await page.goto(`/orders/${id}`);
  await page.getByRole('button', { name: '取消工单', exact: true }).click();
  const dialog = page.getByRole('alertdialog');
  await dialog.getByLabel('取消原因', { exact: false }).fill('客户不再需要');
  const response = page.waitForResponse(candidate => candidate.request().method() === 'POST' && new URL(candidate.url()).pathname === `/orders/${id}`);
  await dialog.getByRole('button', { name: '取消工单', exact: true }).click();
  expect((await response).status()).toBe(200);
}

const deliveryFacts = (id: string) => withDb(async db => (await db.query<{
  status: string; collect: boolean; carrier: string | null; priceRevision: number; charges: Record<string, string | null> | null;
}>(`SELECT o.status::text, o."isSfCollect" AS collect, s."carrierCode" AS carrier, o."priceRevision",
    (SELECT json_object_agg(c."businessKey", c.status::text || ' ' || COALESCE(c.amount::text, '待核价')) FROM "OrderCustomerCharge" c WHERE c."orderId"=o.id) AS charges
  FROM "Order" o JOIN "OrderShipment" s ON s."orderId"=o.id AND s.sequence=1 WHERE o.id=$1`, [id])).rows[0]!);

for (const purpose of ['普通', '寄样品'] as const) {
  test(`未提交的${purpose}草稿在详情页切换顺丰到付，提交时按所选配送方式收费`, async ({ page }) => {
    test.setTimeout(180_000);
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    await login(page, { username: E2E_USERS.sales.username, password: E2E_PASSWORD, from: '/orders/new' });
    const name = `到付${purpose} ${randomUUID().slice(0, 8)}`;
    const id = purpose === '普通' ? await createStandardDraftFromPage(page, name, 1000) : await saveSampleDraftFromPage(page, purpose, name);
    if (purpose === '普通') await addDesignToOrder(id);
    await page.goto(`/orders/${id}`);
    const unquoted = { status: 'DRAFT', priceRevision: 0, charges: null };
    const mark = page.getByRole('button', { name: '标记顺丰到付', exact: true });
    const unmark = page.getByRole('button', { name: '取消顺丰到付', exact: true });

    await mark.click();
    await expect(unmark).toBeVisible();
    expect(await deliveryFacts(id)).toEqual({ ...unquoted, collect: true, carrier: 'SF' });
    await unmark.click();
    await expect(mark).toBeVisible();
    expect(await deliveryFacts(id)).toEqual({ ...unquoted, collect: false, carrier: 'ZTO' });
    await mark.click();
    await expect(unmark).toBeVisible();
    await page.reload();
    await expect(unmark).toBeVisible();

    await page.getByRole('button', { name: '提交工单', exact: true }).click();
    await page.getByRole('button', { name: '确认最新报价并提交', exact: true }).click();
    await expect.poll(async () => (await deliveryFacts(id)).status).not.toBe('DRAFT');
    const submitted = await deliveryFacts(id);
    expect(submitted).toMatchObject({ collect: true, carrier: 'SF' });
    expect(submitted.charges!['SHIPMENT:1:SHIPPING_FEE']).toMatch(/ 0\.00$/);
    expect(submitted.charges!['SHIPMENT:1:PACKING_MATERIAL']).toMatch(/^ESTIMATED (?!0\.00)\d/);
    expect(errors).toEqual([]);
  });
}

for (const purpose of ['普通', '寄样品', '打样'] as const) {
  test(`未提交的${purpose}草稿，销售本人和管理员都能在详情页取消`, async ({ page, browser }) => {
    test.setTimeout(240_000);
    const errors: string[] = [];
    const context = await browser.newContext({ baseURL: test.info().project.use.baseURL });
    try {
      const adminPage = await context.newPage();
      for (const current of [page, adminPage]) current.on('pageerror', error => errors.push(error.message));
      await login(page, { username: E2E_USERS.sales.username, password: E2E_PASSWORD, from: '/orders' });
      await login(adminPage, { username: E2E_USERS.owner.username, password: E2E_PASSWORD, from: '/orders' });
      for (const [operator, current] of [[E2E_USERS.sales.username, page], [E2E_USERS.owner.username, adminPage]] as const) {
        // 建单页按标签页保留本批工单，每张草稿使用独立标签页。
        const form = await page.context().newPage();
        form.on('pageerror', error => errors.push(error.message));
        await form.goto('/orders/new');
        const name = `取消${purpose} ${randomUUID().slice(0, 8)}`;
        const id = purpose === '普通' ? await createStandardDraftFromPage(form, name, 1000) : await saveSampleDraftFromPage(form, purpose, name);
        expect(await draftFacts(id)).toMatchObject({ status: 'DRAFT', priceRevision: 0, revisions: 0 });
        await cancelFromDetail(current, id);
        await expect.poll(() => draftFacts(id)).toEqual({ status: 'CANCELLED', priceRevision: 0, submitted: false, revisions: 0, remark: '取消：客户不再需要', operator });
        await current.goto(`/orders/${id}`);
        await expect(current.getByText('已取消', { exact: true }).first()).toBeVisible();
        await expect(current.getByRole('button', { name: '取消工单', exact: true })).toHaveCount(0);
      }
      expect(errors).toEqual([]);
    } finally { await context.close(); }
  });
}

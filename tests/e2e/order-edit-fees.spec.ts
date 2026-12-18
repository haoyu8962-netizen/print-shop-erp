import { expect, test, type Browser, type Page } from '@playwright/test';
import { addDesignToOrder, saveSampleDraftFromPage } from './_order-draft';
import { randomUUID } from 'node:crypto';
import { E2E_PASSWORD, E2E_USERS, expectNoNextErrorOverlay, getUserIdByUsername, login, withDb } from './_helpers';
import { expectReadableAcrossThemes } from './_viewport-themes';

const feeFacts = (id: string) => withDb(async db => (await db.query<{ status: string; pricing: string; total: string; confirmed: string | null; charges: { code: string; status: string; amount: string | null }[] }>(
  `SELECT o.status::text, o."pricingStatus"::text AS pricing, o."totalAmount"::text AS total, o."confirmedFee"::text AS confirmed,
     (SELECT json_agg(json_build_object('code',k.code,'status',c.status,'amount',c.amount::text) ORDER BY k.code)
      FROM "OrderCustomerCharge" c JOIN "CustomerChargeCategory" k ON k.id=c."categoryId" WHERE c."orderId"=o.id) AS charges
   FROM "Order" o WHERE o.id=$1`, [id])).rows[0]!);

/** 外部销售从新建页保存样品工单，补上设计图后提交。 */
async function submitSampleAsSales(browser: Browser, purpose: '寄样品' | '打样', errors: string[]): Promise<string> {
  const context = await browser.newContext({ baseURL: test.info().project.use.baseURL });
  try {
    const page = await context.newPage();
    page.on('pageerror', error => errors.push(error.message));
    await login(page, { username: E2E_USERS.sales.username, password: E2E_PASSWORD, from: '/orders/new' });
    const id = await saveSampleDraftFromPage(page, purpose, `收费入口 ${Date.now()}`);
    if (purpose === '打样') {
      await addDesignToOrder(id);
      await page.reload();
    }
    await page.getByRole('button', { name: /^提交工单$/ }).click();
    const latest = page.getByRole('button', { name: '确认最新报价并提交', exact: true });
    const status = async () => (await feeFacts(id)).status;
    await expect.poll(async () => ((await latest.isVisible()) ? 'confirm' : await status()), { timeout: 20_000 }).not.toBe('DRAFT');
    if (await latest.isVisible()) await latest.click();
    // 寄样品材料齐备时提交后直接进入打包。
    await expect.poll(status, { timeout: 20_000 }).toMatch(/^(PENDING_FACTORY|SUBMITTED|CONFIRMED|PACKING)$/);
    await expectNoNextErrorOverlay(page);
    return id;
  } finally { await context.close(); }
}

const extraFees = (page: Page) => page.getByRole('heading', { name: '版费与其他费用', exact: true });

async function saveProofTotal(page: Page, amount: string, reason: string) {
  await page.locator('summary').filter({ hasText: '整单核价' }).click();
  const review = page.locator('[data-slot="order-pricing-review"]');
  await review.getByRole('textbox', { name: '整单总价（元）', exact: true }).fill(amount);
  await review.getByRole('textbox', { name: '定价依据', exact: true }).fill(reason);
  await review.getByRole('button', { name: '确认工厂核价', exact: true }).click();
}

test('待核价打样的编辑页只提供整单核价，确认后仍可调整总价', async ({ page, browser }) => {
  test.setTimeout(240_000);
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  const id = await submitSampleAsSales(browser, '打样', errors);
  expect(await feeFacts(id)).toMatchObject({ status: 'PENDING_FACTORY', pricing: 'PENDING_ADMIN_CONFIRMATION', confirmed: null,
    charges: [{ code: 'SAMPLE_FEE', status: 'PENDING_AMOUNT', amount: null }] });
  await login(page, { username: E2E_USERS.owner.username, password: E2E_PASSWORD, from: `/orders/${id}/edit` });
  await expect(page.locator('#saved-fees')).toContainText('待核定');
  await expect(extraFees(page)).toHaveCount(0);
  await expect(page.getByText('管理员已确认', { exact: true })).toHaveCount(0);
  await expect(page.locator('input[value="null"]')).toHaveCount(0);
  await expectReadableAcrossThemes(page, '#saved-fees', 'proof-fees');
  await saveProofTotal(page, '88', '打样整单价');
  await expect.poll(() => feeFacts(id)).toMatchObject({ status: 'CONFIRMED', pricing: 'ADMIN_CONFIRMED', total: '88.00', confirmed: '88.00',
    charges: [{ code: 'SAMPLE_FEE', amount: '88.00' }] });
  // 编辑区随新版本重建后整单核价收起，上一次的结果仍要看得到。
  await expect(page.locator('details').filter({ has: page.locator('summary', { hasText: '整单核价' }) })).not.toHaveAttribute('open', { timeout: 30_000 });
  await expect(page.locator('#saved-fees')).toContainText('88.00');
  await expect(page.getByRole('status').filter({ hasText: /费用已确认：.*工单总额 88\.00/ })).toBeInViewport();

  await page.goto(`/orders/${id}/edit`);
  await expect(page.locator('#saved-fees')).toContainText('88.00');
  await expect(extraFees(page)).toHaveCount(0);
  await expect(page.locator('#fulfillment-pricing')).toHaveCount(0);
  await expect(page.getByRole('heading', { name: '物流费用确认', exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: '添加地址 2', exact: true }).click();
  const address = page.getByRole('region', { name: '添加收货地址' });
  await expect(address.getByRole('button', { name: '预览费用' })).toBeVisible();
  await expect(address.getByText('人工物流费用（选填）', { exact: true })).toHaveCount(0);

  await page.goto(`/orders/${id}/edit`);
  await saveProofTotal(page, '90', '客户改尺寸后重新核定');
  await expect.poll(() => feeFacts(id)).toMatchObject({ status: 'CONFIRMED', pricing: 'ADMIN_CONFIRMED', total: '90.00', confirmed: '90.00' });
  expect(errors).toEqual([]);
});

test('寄样单的编辑页不提供版费与附加费，保留物流费用确认', async ({ page, browser }) => {
  test.setTimeout(240_000);
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  const id = await submitSampleAsSales(browser, '寄样品', errors);
  const before = await feeFacts(id);
  expect(before).toMatchObject({ pricing: 'AUTO_CONFIRMED' });
  expect(before.charges.map(charge => charge.code)).toEqual(['PACKING_MATERIAL', 'SHIPPING_FEE']);
  await login(page, { username: E2E_USERS.owner.username, password: E2E_PASSWORD, from: `/orders/${id}/edit` });
  await expect(page.locator('#saved-fees')).toContainText('快递费');
  await expect(extraFees(page)).toHaveCount(0);
  await expect(page.getByRole('heading', { name: '物流费用确认', exact: true })).toBeVisible();
  await expect(page.locator('summary').filter({ hasText: '整单核价' })).toHaveCount(0);
  expect(await feeFacts(id)).toEqual(before);

  const freight = page.locator('#fulfillment-pricing');
  await freight.getByLabel('实际对客快递费（元，选填）').fill('9.50');
  await freight.getByLabel('收费调整说明').fill('快递公司账单');
  await freight.getByRole('button', { name: '预览费用差额', exact: true }).click();
  await freight.getByRole('button', { name: '确认物流费用', exact: true }).click();
  await expect.poll(async () => (await feeFacts(id)).charges.find(charge => charge.code === 'SHIPPING_FEE')?.amount).toBe('9.50');
  // 表单换成新价格版本并清空后，结果仍要看得到。
  await expect(freight.getByLabel('实际对客快递费（元，选填）')).toHaveValue('', { timeout: 30_000 });
  await expect(page.getByRole('status').filter({ hasText: '物流费用已确认' })).toBeInViewport();
  expect(errors).toEqual([]);
});

test('编辑页保存收费后再添加地址，旧的收费结果随价格版本收起', async ({ page }) => {
  test.setTimeout(240_000);
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  const id = `e2e-edit-fee-result-${randomUUID()}`;
  const sales = await getUserIdByUsername(E2E_USERS.sales.username);
  const admin = await getUserIdByUsername(E2E_USERS.owner.username);
  await withDb(async (client) => {
    const book = (await client.query(`SELECT id FROM "CustomerPriceBook" WHERE purpose='LOGISTICS' AND "settlementType"='EXTERNAL_SALES' AND "isActive" ORDER BY "effectiveFrom" DESC LIMIT 1`)).rows[0];
    await client.query(`INSERT INTO "Order" (id,"orderNo","submitterId","submitterRole","createdById","settlementType",status,"customName","receiverName","receiverPhone","receiverAddress","processingAmount","totalAmount","updatedAt") VALUES ($1,$1,$2,'SALES',$2,'EXTERNAL_SALES','CONFIRMED','收费结果工单','原收件人','13800138000','广东省佛山市测试路1号',100,130,NOW())`, [id, sales]);
    await client.query(`INSERT INTO "OrderItem" (id,"orderId",sequence,name,"pricingRoute","productStructure","paperType","paperWeightGsm",quantity,crafts,"foilTechnique","subtotal","updatedAt") VALUES ($1,$2,1,'收费结果款','STOCK_BLANK','STANDARD_ENVELOPE','珠光艳闪',160,1000,ARRAY[]::text[],'FLAT',100,NOW())`, [`${id}-item`, id]);
    await client.query(`INSERT INTO "OrderShipment" (id,"orderId",sequence,"receiverName","receiverPhone","receiverAddress","destinationProvince","carrierCode","updatedAt") VALUES ($1,$2,1,'原收件人','13800138000','广东省佛山市测试路1号','广东','ZTO',NOW())`, [`${id}-source`, id]);
    await client.query(`INSERT INTO "OrderShipmentLine" (id,"shipmentId","orderItemId",quantity) VALUES ($1,$2,$3,1000)`, [`${id}-line`, `${id}-source`, `${id}-item`]);
    for (const [code, amount] of [['SHIPPING_FEE', '20'], ['PACKING_MATERIAL', '10']]) {
      await client.query(`INSERT INTO "OrderCustomerCharge" (id,"orderId","shipmentId","categoryId","priceBookId","businessKey",description,amount,"createdById","updatedAt") SELECT $1,$2,$3,c.id,$4,$5,c.name,$6,$7,NOW() FROM "CustomerChargeCategory" c WHERE code=$8`, [`${id}-${code}`, id, `${id}-source`, book.id, `SHIPMENT:1:${code}`, amount, admin, code]);
    }
  });
  const facts = () => withDb(async (db) => (await db.query<{ priceRevision: number; shipments: number }>(`SELECT "priceRevision", (SELECT count(*)::int FROM "OrderShipment" WHERE "orderId"=$1) AS shipments FROM "Order" WHERE id=$1`, [id])).rows[0]!);
  await login(page, { username: E2E_USERS.owner.username, password: E2E_PASSWORD, from: `/orders/${id}/edit` });
  const before = (await facts()).priceRevision;
  await page.getByRole('button', { name: '编辑全部收费', exact: true }).click();
  const editor = page.locator('#admin-fee-editor');
  await editor.getByLabel('定价依据').fill('客户协议价');
  await editor.getByRole('button', { name: '保存收费', exact: true }).click();
  const result = page.getByRole('status').filter({ hasText: '收费已保存，工单总额' });
  await expect(result).toBeVisible({ timeout: 60_000 });
  await expect.poll(async () => (await facts()).priceRevision).toBe(before + 1);

  // 添加地址让总额重新待核对：页面不能同时留着上一次“收费已保存”的旧金额。
  await page.getByRole('button', { name: '添加地址 2', exact: true }).click();
  const form = page.getByRole('region', { name: '添加收货地址' });
  await form.getByLabel('收件人', { exact: true }).fill('第二地址收件人');
  await form.getByLabel('收货电话', { exact: true }).fill('13900139000');
  await form.getByRole('textbox', { name: '收货地址', exact: true }).fill('江西省南昌市测试路2号');
  await form.getByLabel('计费省份').fill('江西');
  await form.getByRole('spinbutton').fill('400');
  await form.getByRole('button', { name: '预览费用' }).click();
  await form.getByRole('button', { name: '保存地址' }).click();
  await expect.poll(async () => (await facts()).shipments, { timeout: 60_000 }).toBe(2);
  await expect(page.getByText('新增地址或修改内容后费用待核对', { exact: false })).toBeVisible({ timeout: 60_000 });
  await expect(result).toHaveCount(0);
  expect(errors).toEqual([]);
});

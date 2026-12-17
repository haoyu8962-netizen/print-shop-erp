import AxeBuilder from '@axe-core/playwright';
import sharp from 'sharp';
import { test, expect, type Locator } from '@playwright/test';
import { Client } from 'pg';
import { randomUUID } from 'node:crypto';
import Decimal from 'decimal.js';
import {
  login,
  E2E_PASSWORD,
  E2E_USERS,
  getUserIdByUsername,
  selectExternalSalesForAdminOrder,
  withDb,
} from './_helpers';
import { serveDesignUploads } from './_design-upload';

test('管理员添加分货地址，预览不落库，保存后详情与费用一致，旧页面不能重复保存', async ({
  page,
  context,
  browser,
}) => {
  test.setTimeout(120_000);
  const client = new Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  const id = `e2e-multi-address-${randomUUID()}`;
  const sales = await getUserIdByUsername(E2E_USERS.sales.username);
  const admin = await getUserIdByUsername(E2E_USERS.owner.username);
  try {
    const book = (
      await client.query(
        `SELECT id FROM "CustomerPriceBook" WHERE purpose='LOGISTICS' AND "settlementType"='EXTERNAL_SALES' AND "isActive" ORDER BY "effectiveFrom" DESC LIMIT 1`,
      )
    ).rows[0];
    expect(book, '开发库应有物流价目').toBeTruthy();
    await client.query('BEGIN');
    await client.query(
      `INSERT INTO "Order" (id,"orderNo","submitterId","submitterRole","createdById","settlementType",status,"customName","receiverName","receiverPhone","receiverAddress","processingAmount","totalAmount","updatedAt") VALUES ($1,$1,$2,'SALES',$2,'EXTERNAL_SALES','SUBMITTED','多地址回归工单','原收件人','13800138000','广东省佛山市测试路1号',100,130,NOW())`,
      [id, sales],
    );
    await client.query(
      `INSERT INTO "OrderItem" (id,"orderId",sequence,name,"pricingRoute","productStructure","paperType","paperWeightGsm",quantity,crafts,"foilTechnique","subtotal","updatedAt") VALUES ($1,$2,1,'分货测试款','STOCK_BLANK','STANDARD_ENVELOPE','珠光艳闪',160,1000,ARRAY[]::text[],'FLAT',100,NOW())`,
      [`${id}-item`, id],
    );
    await client.query(
      `INSERT INTO "OrderShipment" (id,"orderId",sequence,"receiverName","receiverPhone","receiverAddress","destinationProvince","carrierCode","updatedAt") VALUES ($1,$2,1,'原收件人','13800138000','广东省佛山市测试路1号','广东','ZTO',NOW())`,
      [`${id}-source`, id],
    );
    await client.query(
      `INSERT INTO "OrderShipmentLine" (id,"shipmentId","orderItemId",quantity) VALUES ($1,$2,$3,1000)`,
      [`${id}-line`, `${id}-source`, `${id}-item`],
    );
    for (const [code, amount] of [
      ['SHIPPING_FEE', '20'],
      ['PACKING_MATERIAL', '10'],
    ]) {
      await client.query(
        `INSERT INTO "OrderCustomerCharge" (id,"orderId","shipmentId","categoryId","priceBookId","businessKey",description,amount,"createdById","updatedAt") SELECT $1,$2,$3,c.id,$4,$5,c.name,$6,$7,NOW() FROM "CustomerChargeCategory" c WHERE code=$8`,
        [
          `${id}-${code}`,
          id,
          `${id}-source`,
          book.id,
          `SHIPMENT:1:${code}`,
          amount,
          admin,
          code,
        ],
      );
    }
    await client.query('UPDATE "Order" SET remark=$2 WHERE id=$1', [id, '先核对样稿\n再安排生产']);
    await client.query('COMMIT');
    const read = async () =>
      (
        await client.query(
          `SELECT "totalAmount"::text, "priceRevision", "editVersion", (SELECT count(*)::int FROM "OrderShipment" WHERE "orderId"=$1) AS count FROM "Order" WHERE id=$1`,
          [id],
        )
      ).rows[0];
    await login(page, {
      username: E2E_USERS.owner.username,
      password: E2E_PASSWORD,
      from: `/orders/${id}/edit`,
    });
    const stale = await context.newPage();
    await stale.goto(`/orders/${id}/edit`);
    const fill = async (target: typeof page) => {
      await target
        .getByRole('button', { name: '添加地址 2', exact: true })
        .click();
      const form = target.getByRole('region', { name: '添加收货地址' });
      await form.getByLabel('收件人', { exact: true }).fill('第二地址收件人');
      await form.getByLabel('收货电话', { exact: true }).fill('13900139000');
      await form
        .getByRole('textbox', { name: '收货地址', exact: true })
        .fill('江西省南昌市测试路2号');
      await form.getByLabel('计费省份').fill('江西');
      await form.getByRole('spinbutton').fill('400');
      await form.getByRole('button', { name: '预览费用' }).click();
      await expect(
        form.getByRole('button', { name: '保存地址' }),
      ).toBeVisible();
      return form;
    };
    const before = await read();
    const form = await fill(page);
    const staleForm = await fill(stale);
    expect(await read()).toEqual(before);
    await expect(form).toContainText('1000 → 600');
    await form.getByRole('button', { name: '保存地址' }).click();
    await expect.poll(async () => (await read()).count).toBe(2);
    await staleForm.getByRole('button', { name: '保存地址' }).click();
    await expect(staleForm.getByRole('alert')).toContainText('已变化');
    expect((await read()).count).toBe(2);
    const charges = (
      await client.query(
        `SELECT amount::text FROM "OrderCustomerCharge" WHERE "orderId"=$1`,
        [id],
      )
    ).rows;
    expect(charges).toHaveLength(4);
    const sum = charges.reduce(
      (sum, row) => sum.plus(row.amount),
      new Decimal(100),
    );
    expect((await read()).totalAmount).toBe(sum.toFixed(2));
    const allocations = (
      await client.query(
        `SELECT s.sequence,l.quantity FROM "OrderShipment" s JOIN "OrderShipmentLine" l ON l."shipmentId"=s.id WHERE s."orderId"=$1 ORDER BY s.sequence`,
        [id],
      )
    ).rows;
    expect(allocations).toEqual([
      { sequence: 1, quantity: 600 },
      { sequence: 2, quantity: 400 },
    ]);
    await page.goto(`/orders/${id}`);
    await expect(
      page
        .locator('#detail-delivery-records')
        .getByText('江西省南昌市测试路2号', { exact: false }),
    ).toBeVisible();
    await expect(page.locator('#detail-delivery-records')).toContainText(
      '第二地址收件人',
    );
    await expect(page.locator('[data-slot="order-remark"]')).toContainText('先核对样稿\n再安排生产');
    await page.goto(`/orders/${id}/edit`);
    await expect(page.getByRole('textbox', { name: /工单备注/ })).toHaveValue('先核对样稿\n再安排生产');
    const salesContext = await browser.newContext({ baseURL: new URL(page.url()).origin });
    try {
      const salesPage = await salesContext.newPage();
      await login(salesPage, { username: E2E_USERS.sales.username, password: E2E_PASSWORD, from: `/orders/${id}` });
      await expect(salesPage.getByRole('heading', { name: '发货与收货（2）' })).toBeVisible();
      await expect(salesPage.getByText('江西省南昌市测试路2号', { exact: true })).toBeVisible();
      await expect(salesPage.getByText('第二地址收件人', { exact: false })).toHaveCount(1);
      await expect(salesPage.getByText(/地址 2 ·/).first()).toBeVisible();
      await expect(salesPage.locator('[data-slot="order-remark"]')).toContainText('先核对样稿');
      await expect(salesPage.locator('[data-slot="admin-route-error"]')).toHaveCount(0);
    } finally { await salesContext.close(); }
    await stale.close();
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    await client.end();
  }
});

test('更正收件人和电话后，键入门牌或粘贴街道都保留更正内容', async ({ page }) => {
  test.setTimeout(120_000);
  const name = `收件信息更正 ${randomUUID()}`;
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await login(page, {
    username: E2E_USERS.owner.username,
    password: E2E_PASSWORD,
    from: '/orders/new',
  });
  await selectExternalSalesForAdminOrder(page);
  const form = page.locator('[data-slot="order-form-b"]');
  await form.getByRole('textbox', { name: '工单名称', exact: true }).fill(name);
  const remark = form.getByRole('textbox', { name: '工单备注', exact: true });
  const expectContact = async (nameField: Locator, phoneField: Locator, expected: [string, string]) => {
    await expect.soft(nameField).toHaveValue(expected[0]);
    await expect.soft(phoneField).toHaveValue(expected[1]);
  };
  const pasteReplacing = async (target: Locator, text: string) => {
    await remark.fill(text);
    await remark.press('ControlOrMeta+a');
    await remark.press('ControlOrMeta+c');
    await target.press('ControlOrMeta+a');
    await target.press('ControlOrMeta+v');
    await expect(target).toHaveValue(text);
  };

  const address = form.getByRole('textbox', { name: '收货地址', exact: true });
  const receiver = form.getByRole('textbox', { name: '收件人', exact: true });
  const phone = form.getByRole('textbox', { name: '收货电话', exact: true });
  await address.pressSequentially('王建国 13800138000 广东省佛山市南海区测试路1号');
  await expectContact(receiver, phone, ['王建国', '13800138000']);
  // 粘贴完整收件信息时，用识别到的新联系人替换原内容。
  await pasteReplacing(address, '陈新人 13700137000 浙江省杭州市测试路6号');
  await expectContact(receiver, phone, ['陈新人', '13700137000']);
  await receiver.fill('李更正');
  await phone.fill('13800138111');
  await pasteReplacing(address, '广东省佛山市南海区新测试路8号');
  await expectContact(receiver, phone, ['李更正', '13800138111']);

  await form.getByRole('button', { name: '添加地址 2', exact: true }).click();
  const extra = form.getByRole('group', { name: '多地址发货', exact: true });
  const extraAddress = extra.getByRole('textbox', { name: '详细地址', exact: true });
  const extraReceiver = extra.getByLabel('收货人', { exact: true });
  const extraPhone = extra.getByLabel('联系电话', { exact: true });
  await extraAddress.pressSequentially('赵第二 13900139000 江西省南昌市测试路2号');
  await expectContact(extraReceiver, extraPhone, ['赵第二', '13900139000']);
  await extra.getByRole('spinbutton').fill('400');
  await extraReceiver.fill('周更正');
  await extraPhone.fill('13900139222');
  await extraAddress.press('ControlOrMeta+End');
  await extraAddress.press('Backspace');
  await extraAddress.press('Backspace');
  await extraAddress.pressSequentially('3号');
  await expect(extraAddress).toHaveValue('赵第二 13900139000 江西省南昌市测试路3号');
  await expectContact(extraReceiver, extraPhone, ['周更正', '13900139222']);
  // 粘贴的内容没有联系人时，只更新地址。
  await pasteReplacing(extraAddress, '江西省南昌市测试路5号');
  await expectContact(extraReceiver, extraPhone, ['周更正', '13900139222']);

  await remark.fill('');
  await form.getByRole('spinbutton', { name: '数量', exact: true }).fill('1000');
  await page.getByRole('button', { name: '保存草稿', exact: true }).click();
  await page.waitForURL(/\/orders\/(?!new\b)[a-z0-9]+$/, { timeout: 45_000 });
  const rows = await withDb(async (db) => (await db.query(
    `SELECT s.sequence,s."receiverName",s."receiverPhone",s."receiverAddress",s."destinationProvince"
     FROM "OrderShipment" s JOIN "Order" o ON o.id=s."orderId"
     WHERE o."customName"=$1 ORDER BY s.sequence`,
    [name],
  )).rows);
  expect(rows).toEqual([
    { sequence: 1, receiverName: '李更正', receiverPhone: '13800138111',
      receiverAddress: '广东省佛山市南海区新测试路8号', destinationProvince: '广东' },
    { sequence: 2, receiverName: '周更正', receiverPhone: '13900139222',
      receiverAddress: '江西省南昌市测试路5号', destinationProvince: '江西' },
  ]);

  await expect(page.getByText('江西省南昌市测试路5号').first()).toBeVisible();
  expect(errors).toEqual([]);
});

test('重新粘贴相同的收货信息后，保存的联系人与页面显示一致', async ({ page }) => {
  test.setTimeout(120_000);
  const name = `重新粘贴收件信息 ${randomUUID()}`;
  const original = '王建国 13800138000 广东省佛山市南海区测试路1号';
  await login(page, {
    username: E2E_USERS.owner.username,
    password: E2E_PASSWORD,
    from: '/orders/new',
  });
  await selectExternalSalesForAdminOrder(page);
  const form = page.locator('[data-slot="order-form-b"]');
  await form.getByRole('textbox', { name: '工单名称', exact: true }).fill(name);
  await form.getByRole('spinbutton', { name: '数量', exact: true }).fill('1000');
  const address = form.getByRole('textbox', { name: '收货地址', exact: true });
  const receiver = form.getByRole('textbox', { name: '收件人', exact: true });
  const phone = form.getByRole('textbox', { name: '收货电话', exact: true });
  await address.fill(original);
  await receiver.fill('李正');
  await receiver.press('ArrowLeft');
  await receiver.pressSequentially('更');
  await expect(receiver).toHaveValue('李更正');
  await phone.fill('13800138111');

  await address.press('ControlOrMeta+a');
  await address.press('ControlOrMeta+c');
  await address.press('ControlOrMeta+v');
  await expect(address).toHaveValue(original);
  // 粘贴的内容带有联系人，按识别结果替换更正过的内容。
  await expect(receiver).toHaveValue('王建国');
  await expect(phone).toHaveValue('13800138000');

  // 清空后保持为空，不显示没有保存到表单的识别结果。
  await receiver.fill('');
  await expect(receiver).toHaveValue('');
  await receiver.fill('李更正');
  const shown = { receiverName: await receiver.inputValue(), receiverPhone: await phone.inputValue() };
  await page.getByRole('button', { name: '保存草稿', exact: true }).click();
  await page.waitForURL(/\/orders\/(?!new\b)[a-z0-9]+$/, { timeout: 45_000 });
  const saved = await withDb(async (db) => (await db.query(
    `SELECT s."receiverName",s."receiverPhone",o."receiverPhone" AS "orderPhone"
     FROM "OrderShipment" s JOIN "Order" o ON o.id=s."orderId" WHERE o."customName"=$1`,
    [name],
  )).rows);
  expect(shown).toEqual({ receiverName: '李更正', receiverPhone: '13800138000' });
  expect(saved).toEqual([{ ...shown, orderPhone: shown.receiverPhone }]);
});

test('建单地址没有写明省份时快递费待核价，补上省份后按该省报价', async ({ page }) => {
  await login(page, {
    username: E2E_USERS.owner.username,
    password: E2E_PASSWORD,
    from: '/orders/new',
  });
  await selectExternalSalesForAdminOrder(page);
  const form = page.locator('[data-slot="order-form-b"]');
  await form.getByRole('spinbutton', { name: '数量', exact: true }).fill('1000');
  const address = form.getByRole('textbox', { name: '收货地址', exact: true });
  const shippingFee = page.getByRole('region', { name: '费用明细', exact: true })
    .locator('dl > div').filter({ has: page.getByRole('term').filter({ hasText: /^快递费/ }) });
  await address.fill('张广东 13800138000 北京路88号');
  await expect(form.getByText('未识别，请在地址中写明省市（如广东省佛山市），否则快递费待核价', { exact: true })).toBeVisible();
  await expect(shippingFee).toContainText('省份待确认');
  await expect(shippingFee.getByRole('definition')).toHaveText('待核价', { timeout: 30_000 });
  await address.fill('张广东 13800138000 新疆乌鲁木齐市北京路88号');
  await expect(form.getByText('新疆', { exact: true })).toBeVisible();
  await expect(shippingFee).toContainText('快递费 中通 · 新疆');
  await expect(shippingFee.getByRole('definition')).toContainText(/¥\s*\d/, { timeout: 30_000 });
  // 地址末尾带公司名时，仍按写明的省份报价。
  await address.fill('张三 13800138000 广东省佛山市南海区桂城街道测试路1号某某科技有限公司');
  await expect(form.getByText('广东', { exact: true })).toBeVisible();
  await expect(shippingFee).toContainText('快递费 中通 · 广东');
  await expect(shippingFee.getByRole('definition')).toContainText(/¥\s*\d/, { timeout: 30_000 });
});

test('勾选再取消顺丰到付后，每个地址仍按原来的省份报价并保存', async ({ page }) => {
  test.setTimeout(120_000);
  const name = `到付切换 ${randomUUID()}`;
  await login(page, { username: E2E_USERS.owner.username, password: E2E_PASSWORD, from: '/orders/new' });
  await selectExternalSalesForAdminOrder(page);
  const form = page.locator('[data-slot="order-form-b"]');
  const extra = form.getByRole('group', { name: '多地址发货', exact: true });
  const collect = form.getByRole('checkbox', { name: /顺丰到付/ });
  const shippingFee = page.getByRole('region', { name: '费用明细', exact: true })
    .locator('dl > div').filter({ has: page.getByRole('term').filter({ hasText: /^快递费/ }) });
  await form.getByRole('textbox', { name: '工单名称', exact: true }).fill(name);
  await form.getByRole('spinbutton', { name: '数量', exact: true }).fill('1000');
  await form.getByRole('textbox', { name: '收货地址', exact: true }).fill('张三 13800138000 广东省佛山市南海区测试路1号');
  await form.getByRole('button', { name: '添加地址 2', exact: true }).click();
  await extra.getByLabel('详细地址').nth(0).fill('李四 13900139000 浙江省杭州市测试路2号');
  await extra.getByRole('spinbutton').nth(0).fill('300');
  await form.getByRole('button', { name: '添加地址 3', exact: true }).click();
  await extra.getByLabel('详细地址').nth(1).fill('王五 13900139001 江西省南昌市测试路3号');
  await extra.getByRole('spinbutton').nth(1).fill('200');
  await expect(shippingFee).toContainText('快递费 中通 · 3 个地址');
  await expect(shippingFee.getByRole('definition')).toContainText(/¥\s*\d/, { timeout: 30_000 });
  const prepaid = (await shippingFee.getByRole('definition').textContent())!;

  await collect.check();
  await expect(shippingFee).toContainText('快递费 · 顺丰到付');
  await expect(shippingFee.getByRole('definition')).toContainText(/¥\s*0\.00/, { timeout: 30_000 });
  // 到付期间改过门牌的地址，取消到付后按新地址的省份计费。
  await extra.getByLabel('详细地址').nth(1).fill('王五 13900139001 江西省九江市测试路3号');
  await collect.uncheck();
  await expect(shippingFee).toContainText('快递费 中通 · 3 个地址');
  await expect(shippingFee.getByRole('definition')).toHaveText(prepaid, { timeout: 30_000 });

  await page.getByRole('button', { name: '保存草稿', exact: true }).click();
  await page.waitForURL(/\/orders\/(?!new\b)[a-z0-9]+$/, { timeout: 45_000 });
  expect(await withDb(async (db) => (await db.query(
    `SELECT s.sequence,s."destinationProvince",s."quotedWeightKg",o."isSfCollect" FROM "OrderShipment" s JOIN "Order" o ON o.id=s."orderId"
     WHERE o."customName"=$1 ORDER BY s.sequence`, [name])).rows)).toEqual([
    { sequence: 1, destinationProvince: '广东', quotedWeightKg: null, isSfCollect: false },
    { sequence: 2, destinationProvince: '浙江', quotedWeightKg: null, isSfCollect: false },
    { sequence: 3, destinationProvince: '江西', quotedWeightKg: null, isSfCollect: false },
  ]);
});

test('手工选择过省份的地址，勾选再取消顺丰到付后仍保留该省份', async ({ page }) => {
  test.setTimeout(120_000);
  const name = `到付保留省份 ${randomUUID()}`;
  await login(page, { username: E2E_USERS.owner.username, password: E2E_PASSWORD, from: '/orders/new' });
  await selectExternalSalesForAdminOrder(page);
  const form = page.locator('[data-slot="order-form-b"]');
  await form.getByRole('textbox', { name: '工单名称', exact: true }).fill(name);
  await form.getByRole('textbox', { name: '收货地址', exact: true }).fill('张三 13800138000 深圳市南山区科技路1号');
  await page.getByRole('button', { name: '寄样品', exact: true }).click();
  await page.getByLabel('收件省份', { exact: true }).selectOption('广东');
  await page.getByRole('button', { name: '局部烫金', exact: true }).click();
  await form.getByRole('spinbutton', { name: '数量', exact: true }).fill('1000');
  const shippingFee = page.getByRole('region', { name: '费用明细', exact: true })
    .locator('dl > div').filter({ has: page.getByRole('term').filter({ hasText: /^快递费/ }) });
  await expect(shippingFee).toContainText('快递费 中通 · 广东');
  const collect = form.getByRole('checkbox', { name: /顺丰到付/ });
  await collect.check();
  await expect(shippingFee).toContainText('快递费 · 顺丰到付');
  await collect.uncheck();
  await expect(shippingFee).toContainText('快递费 中通 · 广东');
  await expect(shippingFee.getByRole('definition')).toContainText(/¥\s*\d/, { timeout: 30_000 });
});

test('顺丰到付时填写带省份的额外地址，提交不会误报费用变化', async ({ page }) => {
  test.setTimeout(120_000);
  const name = `到付提交 ${randomUUID()}`;
  await serveDesignUploads(page);
  await login(page, { username: E2E_USERS.sales.username, password: E2E_PASSWORD, from: '/orders/new' });
  const form = page.locator('[data-slot="order-form-b"]');
  const extra = form.getByRole('group', { name: '多地址发货', exact: true });
  await form.getByRole('textbox', { name: '工单名称', exact: true }).fill(name);
  await form.getByRole('spinbutton', { name: '数量', exact: true }).fill('1000');
  await form.getByRole('checkbox', { name: /顺丰到付/ }).check();
  await form.getByRole('textbox', { name: '收货地址', exact: true }).fill('张三 13800138000 广东省佛山市南海区测试路1号');
  await form.getByRole('button', { name: '添加地址 2', exact: true }).click();
  await extra.getByLabel('详细地址').fill('李四 13900139000 浙江省杭州市测试路2号');
  await extra.getByRole('spinbutton').fill('300');
  await form.locator('input[type="file"]').first().setInputFiles({ name: 'design.png', mimeType: 'image/png',
    buffer: await sharp({ create: { width: 64, height: 64, channels: 3, background: 'white' } }).png().toBuffer() });
  await page.getByRole('button', { name: '创建并提交', exact: true }).click();
  await page.getByRole('dialog').getByRole('button', { name: /^(确认提交并申请核价|确认无误，提交)$/ }).click();
  await expect(page.getByRole('button', { name: '再建一单', exact: true })).toBeVisible({ timeout: 45_000 });
  expect(await withDb(async (db) => (await db.query(
    `SELECT s."destinationProvince",o."isSfCollect",o.status<>'DRAFT' AS submitted FROM "OrderShipment" s JOIN "Order" o ON o.id=s."orderId"
     WHERE o."customName"=$1 ORDER BY s.sequence`, [name])).rows)).toEqual([
    { destinationProvince: null, isSfCollect: true, submitted: true },
    { destinationProvince: null, isSfCollect: true, submitted: true },
  ]);
});

test('部分地址运费待核时，人工定价后的已知合计仍包含其他地址的运费', async ({ page }) => {
  test.setTimeout(150_000);
  const name = `部分运费待核 ${randomUUID()}`;
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await serveDesignUploads(page);
  await login(page, { username: E2E_USERS.owner.username, password: E2E_PASSWORD, from: '/orders/new' });
  await selectExternalSalesForAdminOrder(page);
  const form = page.locator('[data-slot="order-form-b"]');
  const extra = form.getByRole('group', { name: '多地址发货', exact: true });
  await form.getByRole('textbox', { name: '工单名称', exact: true }).fill(name);
  await form.getByRole('spinbutton', { name: '数量', exact: true }).fill('1000');
  await form.getByRole('textbox', { name: '收货地址', exact: true }).fill('张三 13800138000 广东省佛山市南海区测试路1号');
  await form.getByRole('button', { name: '添加地址 2', exact: true }).click();
  await extra.getByLabel('详细地址').fill('李四 13900139000 香港九龙测试路2号');
  await extra.getByRole('spinbutton').fill('500');
  await form.locator('input[type="file"]').first().setInputFiles({ name: 'design.png', mimeType: 'image/png',
    buffer: await sharp({ create: { width: 64, height: 64, channels: 3, background: 'white' } }).png().toBuffer() });

  const amount = (text: string) => new Decimal(text.replace(/[^\d.-]/g, ''));
  const fees = page.getByRole('region', { name: '费用明细', exact: true });
  const total = fees.getByText('已知合计', { exact: true }).locator('xpath=following-sibling::p[1]');
  /** 各收费项（不含款式和地址的组成行）金额之和；待核的项不计入。 */
  const rowSum = async (root: Locator) => (await root.locator('dl > div').evaluateAll((rows) => rows
    .filter((row) => !row.classList.contains('text-xs'))
    .map((row) => row.querySelector('dd')?.textContent?.match(/¥\s*([\d,.]+)/)?.[1] ?? '0')))
    .reduce((sum, value) => sum.plus(amount(value)), new Decimal(0)).toFixed(2);
  await expect(fees.getByText(/计费地区不在中通报价表内/)).toBeVisible({ timeout: 30_000 });
  const automatic = amount(await total.innerText());

  const processing = page.getByRole('group', { name: '款式加工费', exact: true });
  const suggested = amount((await processing.getByText(/^自动报价 ¥/).innerText()));
  await processing.getByRole('button', { name: '人工定价', exact: true }).click();
  await processing.getByLabel('本款加工费（元）').fill('123.45');
  await processing.getByLabel('定价原因').fill('客户协议加工价');
  const packaging = page.getByRole('group', { name: '包装组 1 单价', exact: true });
  const suggestedBag = amount((await fees.locator('dl > div').filter({ has: page.getByRole('term').filter({ hasText: /^入袋/ }) })
    .getByRole('definition').innerText()));
  await packaging.getByRole('button', { name: '人工定价', exact: true }).click();
  await packaging.getByLabel('包装单价（元 / 袋）').fill('0');
  await packaging.getByLabel('定价原因').fill('本次免入袋费');
  const expected = automatic.minus(suggested).minus(suggestedBag).plus('123.45').toFixed(2);
  await expect.poll(async () => amount(await total.innerText()).toFixed(2), { timeout: 15_000 }).toBe(expected);
  expect(await rowSum(fees)).toBe(expected);
  await expect(fees.locator('dl > div').filter({ hasText: '地址 1 · 广东' }).getByRole('definition')).toContainText(/¥\s*\d/);
  await expect(fees.locator('dl > div').filter({ hasText: '地址 2 · 省份待确认' }).getByRole('definition')).toHaveText('待核价');
  await expect(fees.getByText('不含部分地址的快递费', { exact: true })).toBeVisible();

  await page.getByRole('button', { name: '创建并提交', exact: true }).click();
  const review = page.getByRole('dialog');
  await expect(review.getByText('提交前复核', { exact: true })).toBeVisible({ timeout: 30_000 });
  const reviewFees = review.getByRole('region', { name: '费用复核', exact: true });
  await expect(reviewFees.locator('dl > div').filter({ hasText: '地址 2 · 省份待确认' }).getByRole('definition')).toHaveText('待核价');
  expect(await rowSum(reviewFees)).toBe(expected);
  expect(amount(await review.locator('strong').filter({ hasText: '¥' }).last().innerText()).toFixed(2)).toBe(expected);
  for (const width of [375, 1280]) for (const colorScheme of ['light', 'dark'] as const) {
    await page.setViewportSize({ width, height: 800 });
    await page.emulateMedia({ colorScheme });
    await page.evaluate((scheme) => document.documentElement.classList.toggle('dark', scheme === 'dark'), colorScheme);
    await expect.poll(() => page.evaluate(() => document.getAnimations().length)).toBe(0);
    expect(await review.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
    expect((await new AxeBuilder({ page }).include('[role="dialog"]').analyze()).violations).toEqual([]);
  }
  await review.getByRole('button', { name: '确认提交并申请核价', exact: true }).click();
  await expect(page.getByRole('button', { name: '再建一单', exact: true })).toBeVisible({ timeout: 45_000 });
  expect(await withDb(async (db) => (await db.query(
    `SELECT "quotedFee"::text,"totalAmount"::text,"quotedFeeCompleteness"::text FROM "Order" WHERE "customName"=$1`, [name],
  )).rows)).toEqual([{ quotedFee: expected, totalAmount: expected, quotedFeeCompleteness: 'EXCLUDES_MANUAL_ITEMS' }]);
  expect(errors).toEqual([]);
});

test('额外地址的联系信息过长或分配数量有误时说明原因并定位，改正后可以提交', async ({ page }) => {
  test.setTimeout(150_000);
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.route((url) => url.hostname.endsWith('.aliyuncs.com'), (route) =>
    route.request().method() === 'PUT' ? route.abort('failed') : route.continue());
  await login(page, { username: E2E_USERS.sales.username, password: E2E_PASSWORD, from: '/orders/new' });
  const name = `额外地址校验 ${randomUUID()}`;
  const form = page.locator('[data-slot="order-form-b"]');
  const extra = form.getByRole('group', { name: '多地址发货', exact: true });
  await page.getByRole('textbox', { name: '工单名称', exact: true }).fill(name);
  await form.getByRole('spinbutton', { name: '数量', exact: true }).fill('1000');
  await form.getByRole('textbox', { name: '收货地址', exact: true }).fill('张三 13800138000 广东省佛山市南海区测试路1号');
  await form.getByRole('button', { name: '添加地址 2', exact: true }).click();
  await extra.getByLabel('详细地址').fill('李四 13900139000 江西省南昌市测试路2号');
  await extra.getByRole('spinbutton').fill('400');
  type Draft = { values: { customName: string; additionalShipments: Array<Record<string, unknown>> } };
  const draftReady = () => page.evaluate((customName) => Object.values(localStorage).some((value) => {
    if (typeof value !== 'string' || !value.includes(customName)) return false;
    const draft = JSON.parse(value) as Draft;
    return draft.values.additionalShipments[0]?.destinationProvince === '江西'
      && JSON.stringify(draft.values.additionalShipments[0].itemQuantities) === '[400]';
  }), name);
  await expect.poll(draftReady).toBe(true);

  // 本机草稿可能保存着超过长度限制的联系信息，恢复后必须能看到原因。
  await page.goto('/orders');
  await page.evaluate((customName) => {
    for (const [key, value] of Object.entries(localStorage)) {
      if (typeof value !== 'string' || !value.includes(customName)) continue;
      const draft = JSON.parse(value) as Draft;
      Object.assign(draft.values.additionalShipments[0], {
        receiverName: '收'.repeat(65), receiverPhone: '1'.repeat(33), expressCode: 'K'.repeat(33),
      });
      localStorage.setItem(key, JSON.stringify(draft));
    }
  }, name);
  await page.goto('/orders/new');
  await expect(extra.getByLabel('联系电话')).toHaveValue('1'.repeat(33));
  await form.locator('input[type="file"]').first().setInputFiles({ name: 'design.png', mimeType: 'image/png',
    buffer: await sharp({ create: { width: 64, height: 64, channels: 3, background: 'white' } }).png().toBuffer() });
  const submit = page.getByRole('button', { name: '创建并提交', exact: true });
  const summary = page.locator('[data-slot="order-form-errors"]');
  const review = page.getByRole('dialog');
  await submit.click();
  await expect(summary.getByRole('button')).toHaveText([
    '地址 2：收货人过长（最多 64 个字符）',
    '地址 2：收货电话过长（最多 32 个字符）',
    '地址 2：快递代码过长（最多 32 个字符）',
  ]);
  await expect(extra.getByLabel('收货人')).toBeFocused();
  const viewport = page.viewportSize()!;
  await page.emulateMedia({ reducedMotion: 'reduce' });
  for (const [width, height] of [[375, 667], [1280, 800]]) {
    await page.setViewportSize({ width, height });
    for (const theme of ['light', 'dark']) {
      await page.evaluate((value) => document.documentElement.classList.toggle('dark', value === 'dark'), theme);
      await extra.scrollIntoViewIfNeeded();
      await expect.poll(() => page.evaluate(() => document.getAnimations()
        .filter((animation) => animation.playState === 'running' || animation.pending).length)).toBe(0);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
      const { violations } = await new AxeBuilder({ page })
        .include('fieldset[aria-label="多地址发货"]').include('[data-slot="order-form-errors"]')
        .withTags(['wcag2a', 'wcag2aa', 'wcag21aa']).analyze();
      expect(violations).toEqual([]);
      await extra.screenshot({ path: test.info().outputPath(`extra-address-errors-${theme}-${width}.png`) });
    }
  }
  await page.evaluate(() => document.documentElement.classList.remove('dark'));
  await page.setViewportSize(viewport);
  for (const [label, message, value] of [
    ['收货人', '收货人过长（最多 64 个字符）', '李四'],
    ['联系电话', '收货电话过长（最多 32 个字符）', '13900139000'],
    ['快递代码', '快递代码过长（最多 32 个字符）', 'KD-1'],
  ]) {
    const field = extra.getByLabel(label);
    await summary.getByRole('button', { name: message }).click();
    await expect(field).toBeFocused();
    await expect(field).toHaveAttribute('aria-invalid', 'true');
    await expect(field).toHaveAccessibleDescription(new RegExp(message.replace(/[（）]/g, '.')));
    await field.fill(value);
    await expect(field).toHaveAttribute('aria-invalid', 'false');
  }
  await expect(summary).toHaveCount(0);

  const quantity = extra.getByRole('spinbutton');
  for (const [value, message] of [
    ['', '地址 2：款式 #1 的分配数量必须是非负整数'],
    ['0', '地址 2：额外地址至少要分配一个款式的数量'],
    ['1000', '主地址至少要保留一个款式的发货数量'],
  ]) {
    await quantity.fill(value);
    await expect(submit).toBeEnabled();
    await submit.click();
    await expect(summary.getByRole('button', { name: message, exact: true })).toBeVisible();
    await expect(quantity).toBeFocused();
    await expect(quantity).toHaveAttribute('aria-invalid', 'true');
    await expect(review).toHaveCount(0);
  }
  await quantity.fill('400');

  // 手工输入不能超过保存时的长度限制。
  await extra.getByLabel('联系电话').fill('2'.repeat(33));
  await expect(extra.getByLabel('联系电话')).toHaveValue('2'.repeat(32));
  await extra.getByLabel('联系电话').fill('13900139001');
  await expect(submit).toBeEnabled();
  await submit.click();
  await expect(review).toContainText('地址 2 · 400 件');
  await review.getByRole('button', { name: /^(确认提交并申请核价|确认无误，提交)$/ }).click();
  await expect.poll(() => withDb(async (db) => (await db.query(
    `SELECT s."receiverName",s."receiverPhone",s."expressCode" FROM "OrderShipment" s JOIN "Order" o ON o.id=s."orderId"
     WHERE o."customName"=$1 AND s.sequence=2`, [name])).rows), { timeout: 30_000 })
    .toEqual([{ receiverName: '李四', receiverPhone: '13900139001', expressCode: 'KD-1' }]);
  expect(errors).toEqual([]);
});

test('外部销售建单页添加地址并纳入报价和提交复核', async ({ page }) => {
  test.setTimeout(90_000);
  await login(page, {
    username: E2E_USERS.sales.username,
    password: E2E_PASSWORD,
    from: '/orders/new',
  });
  await page
    .getByRole('textbox', { name: '工单名称', exact: true })
    .fill(`E2E 多地址建单 ${randomUUID()}`);
  const form = page.locator('[data-slot="order-form-b"]');
  const note = '先核对样稿\n再安排生产';
  await form.getByRole('textbox', { name: '工单备注', exact: true }).fill(note);
  await expect.poll(() => page.evaluate(() => Object.values(localStorage).some((value) => typeof value === 'string' && value.includes('先核对样稿')))).toBe(true);
  await page.reload();
  await expect(form.getByRole('textbox', { name: '工单备注', exact: true })).toHaveValue(note);

  await form
    .getByRole('group', { name: '工单类型' })
    .getByRole('button', { name: '局部烫金', exact: true })
    .click();
  await form
    .getByRole('group', { name: '纸张材质' })
    .getByRole('button', { name: '艳红珠光纸', exact: true })
    .click();
  await form
    .getByRole('group', { name: '规格' })
    .getByRole('button', { name: '大号封', exact: true })
    .click();
  await form
    .getByRole('group', { name: '克重' })
    .getByRole('button', { name: '160g', exact: true })
    .click();
  await form
    .getByRole('spinbutton', { name: '数量', exact: true })
    .fill('1000');
  await form
    .getByRole('spinbutton', { name: '每包数量', exact: true })
    .fill('10');
  await form
    .getByRole('textbox', { name: '收货地址', exact: true })
    .fill('原收件人 13800138000 广东省佛山市南海区测试路1号');
  await form.getByRole('button', { name: '添加地址 2', exact: true }).click();
  const extra = form.getByRole('group', { name: '多地址发货', exact: true });
  await extra
    .getByLabel('详细地址')
    .fill('第二收件人 13900139000 江西省南昌市测试路2号');
  await extra.getByRole('spinbutton').fill('400');
  await expect(extra.getByLabel('联系电话')).toHaveValue('13900139000');
  await expect(
    page.getByText('快递费 中通 · 2 个地址', { exact: false }),
  ).toBeVisible();
  await form.locator('input[type="file"]').first().setInputFiles({ name: 'design.png', mimeType: 'image/png', buffer: await sharp({ create: { width: 64, height: 64, channels: 3, background: 'white' } }).png().toBuffer() });
  await extra.getByLabel('联系电话').fill('');
  await page.getByRole('button', { name: /^(创建并提交|提交并申请管理员终价)$/ }).click();
  await expect(extra.getByLabel('联系电话')).toHaveAttribute('aria-invalid', 'true');
  await expect(extra.getByText('请填写联系电话', { exact: true })).toBeVisible();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await extra.getByLabel('联系电话').fill('13900139000');
  await page.getByRole('button', { name: /^(创建并提交|提交并申请管理员终价)$/ }).click();
  const review = page.getByRole('dialog');
  await expect(review).toContainText('江西省南昌市测试路2号');
  await expect(review.getByRole('region', { name: '工单备注', exact: true })).toContainText(note);
  await expect(review).toContainText('地址 1 · 600 件');
  await expect(review).toContainText('地址 2 · 400 件');
  await review.getByRole('button', { name: '返回修改', exact: true }).click();
  await expect(extra.getByRole('spinbutton')).toHaveValue('400');
});

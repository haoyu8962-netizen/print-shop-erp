import { randomUUID } from 'node:crypto';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { addDesignToOrder, createStandardDraftFromPage, saveSampleDraftFromPage } from './_order-draft';
import { E2E_PASSWORD, E2E_USERS, login, openFirstOrderItemEditor, submitDraftOrderAndWait, withDb } from './_helpers';

const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aMioAAAAASUVORK5CYII=';

/** 销售从建单页创建并提交寄付广东的局部烫金工单，每包或每盒 10 个，返回工单编号。 */
async function submitOrder(page: Page, quantity: number, boxed = false): Promise<string> {
  const name = `分货计费 ${randomUUID().slice(0, 8)}`;
  await login(page, { username: E2E_USERS.sales.username, password: E2E_PASSWORD, from: '/orders/new' });
  await page.route(url => url.hostname.endsWith('.aliyuncs.com'), route =>
    route.request().method() === 'PUT' ? route.abort('failed') : route.continue());
  await openFirstOrderItemEditor(page);
  const form = page.locator('[data-slot="order-form-b"]');
  await page.getByRole('textbox', { name: '工单名称', exact: true }).fill(name);
  await form.getByRole('spinbutton', { name: '数量', exact: true }).fill(String(quantity));
  if (boxed) await form.getByRole('group', { name: '包装类型', exact: true }).getByRole('button', { name: '装盒', exact: true }).click();
  await form.getByRole('spinbutton', { name: boxed ? '每盒数量' : '每包数量', exact: true }).fill('10');
  await page.getByRole('textbox', { name: '收货地址', exact: true }).fill('测试收货人 13800138000 广东省佛山市南海区测试路1号');
  await form.locator('input[type="file"]').first().setInputFiles({ name: 'fixture.png', mimeType: 'image/png', buffer: Buffer.from(png, 'base64') });
  await page.getByRole('button', { name: /^(创建并提交|提交并申请管理员终价)$/ }).click();
  await page.getByRole('dialog').getByRole('button', { name: /^(确认提交并申请核价|确认无误，提交)$/ }).click();
  await expect(page.getByRole('dialog').getByRole('button', { name: '继续完成', exact: true })).toBeVisible({ timeout: 30_000 });
  // 隔离环境没有对象存储，设计图直接登记；其余写入都经过真实页面。
  const id = await withDb(async db => {
    const order = (await db.query<{ id: string }>('SELECT id FROM "Order" WHERE "customName"=$1', [name])).rows[0]!;
    await db.query(`INSERT INTO "OrderItemDesign" (id,"orderItemId","fileType","fileUrl","fileName","fileSize","uploadedBy")
      SELECT $1,i.id,'IMAGE',$2,'fixture.png',68,o."createdById" FROM "OrderItem" i JOIN "Order" o ON o.id=i."orderId" WHERE o.id=$3`,
    [randomUUID(), `data:image/png;base64,${png}`, order.id]);
    return order.id;
  });
  await page.goto(`/orders/${id}`);
  await submitDraftOrderAndWait(page);
  return id;
}

/** 各地址件数、快递费与纸箱费（待核时给出收费状态），以及合计和逐行相加的明细。 */
const freight = (id: string) => withDb(async db => {
  const shipments = (await db.query<{ quantity: number; shipping: string; carton: string }>(`SELECT
      (SELECT SUM(l.quantity)::int FROM "OrderShipmentLine" l WHERE l."shipmentId"=s.id) AS quantity,
      (SELECT COALESCE(c.amount::text, c.status::text) FROM "OrderCustomerCharge" c JOIN "CustomerChargeCategory" k ON k.id=c."categoryId" WHERE c."shipmentId"=s.id AND k.code='SHIPPING_FEE') AS shipping,
      (SELECT COALESCE(c.amount::text, c.status::text) FROM "OrderCustomerCharge" c JOIN "CustomerChargeCategory" k ON k.id=c."categoryId" WHERE c."shipmentId"=s.id AND k.code='PACKING_MATERIAL') AS carton
    FROM "OrderShipment" s WHERE s."orderId"=$1 ORDER BY s.sequence`, [id])).rows;
  const order = (await db.query<{ total: string; details: string }>(`SELECT o."totalAmount"::text AS total,
      ((SELECT COALESCE(SUM(i.subtotal),0) FROM "OrderItem" i WHERE i."orderId"=o.id)
        + (SELECT COALESCE(SUM(g.subtotal),0) FROM "OrderPackagingGroup" g WHERE g."orderId"=o.id)
        + (SELECT COALESCE(SUM(c.amount),0) FROM "OrderCustomerCharge" c WHERE c."orderId"=o.id))::numeric(12,2)::text AS details
    FROM "Order" o WHERE o.id=$1`, [id])).rows[0]!;
  return { shipments, ...order };
});

/** 在编辑页从指定地址分出部分数量并预览费用，返回表单区域。 */
async function previewSplit(page: Page, id: string, source: number, sequence: number, quantity: number, options: { province?: string; carton?: string; reason?: string } = {}): Promise<Locator> {
  await page.goto(`/orders/${id}/edit`);
  await page.getByRole('button', { name: `添加地址 ${sequence}`, exact: true }).click();
  const form = page.getByRole('region', { name: '添加收货地址' });
  const select = form.getByLabel('从哪个地址分货');
  await select.selectOption(await select.locator('option').filter({ hasText: `地址 ${source} ·` }).getAttribute('value'));
  await form.getByLabel('收件人', { exact: true }).fill('分货收件人');
  await form.getByLabel('收货电话', { exact: true }).fill('13900139000');
  const province = options.province ?? '广东';
  await form.getByRole('textbox', { name: '收货地址', exact: true }).fill(province === '广东' ? '广东省广州市天河区测试路2号' : `${province}测试路2号`);
  await form.getByLabel('计费省份').fill(province);
  await form.getByRole('spinbutton').fill(String(quantity));
  if (options.carton) {
    await form.locator('summary').filter({ hasText: '人工物流费用（选填）' }).click();
    await form.getByLabel('新地址纸箱费', { exact: true }).fill(options.carton);
    await form.getByLabel('人工费用说明', { exact: true }).fill(options.reason ?? '');
  }
  await form.getByRole('button', { name: '预览费用', exact: true }).click();
  await expect(form.getByRole('button', { name: '保存地址', exact: true })).toBeVisible();
  return form;
}

async function saveSplit(form: Locator, id: string, shipments: number) {
  await form.getByRole('button', { name: '保存地址', exact: true }).click();
  await expect.poll(async () => (await freight(id)).shipments.length).toBe(shipments);
}

/** 打开全部收费编辑器：待核的快递费必须留空，按「地址序号 → 金额」填齐后才能保存。 */
async function confirmPendingFreight(page: Page, id: string, amounts: Record<number, string>, reason: string) {
  await page.goto(`/orders/${id}`);
  await page.getByRole('button', { name: '编辑全部收费', exact: true }).click();
  const editor = page.locator('#admin-fee-editor');
  await editor.getByLabel('定价依据').fill(reason);
  const save = editor.getByRole('button', { name: '保存收费', exact: true });
  for (const [sequence, amount] of Object.entries(amounts)) {
    const field = editor.locator('[data-slot="admin-fee-row"]').filter({ has: page.getByRole('heading', { name: `地址 ${sequence} · 快递费`, exact: true }) })
      .getByLabel('收费金额（元）');
    await expect(field).toHaveValue('');
    await expect(editor).toContainText('待填写');
    await expect(save).toBeDisabled();
    await field.fill(amount);
  }
  await save.click();
  await expect.poll(async () => {
    const { shipments } = await freight(id);
    return Object.keys(amounts).map(sequence => shipments[Number(sequence) - 1]!.shipping);
  }).toEqual(Object.values(amounts));
  const result = await freight(id);
  expect(result.total).toBe(result.details);
}

test('新地址只填纸箱费时快递费待核价，管理员填写后才能确认', async ({ page, browser }) => {
  test.setTimeout(180_000);
  const errors: string[] = [];
  const context = await browser.newContext({ baseURL: test.info().project.use.baseURL });
  try {
    const sales = await context.newPage();
    for (const current of [page, sales]) current.on('pageerror', error => errors.push(error.message));
    const id = await submitOrder(sales, 1000);
    await login(page, { from: '/orders' });
    const form = await previewSplit(page, id, 1, 2, 500, { province: '香港', carton: '3.00', reason: '加固纸箱' });
    await expect(form.getByRole('status')).toContainText('地址 2：快递费 待核价，纸箱费 ¥ 3.00');
    await saveSplit(form, id, 2);
    expect((await freight(id)).shipments[1]).toEqual({ quantity: 500, shipping: 'PENDING_AMOUNT', carton: '3.00' });
    await confirmPendingFreight(page, id, { 2: '46.00' }, '香港专线报价');
    expect(errors).toEqual([]);
  } finally { await context.close(); }
});

test('顺丰到付工单分出 500 件到新地址，预览与保存的快递费均为零元，免收记录带操作人', async ({ page, browser }) => {
  test.setTimeout(180_000);
  const errors: string[] = [];
  const context = await browser.newContext({ baseURL: test.info().project.use.baseURL });
  try {
    const sales = await context.newPage();
    for (const current of [page, sales]) current.on('pageerror', error => errors.push(error.message));
    await login(sales, { username: E2E_USERS.sales.username, password: E2E_PASSWORD, from: '/orders/new' });
    const id = await createStandardDraftFromPage(sales, `到付分货 ${randomUUID().slice(0, 8)}`, 1000);
    await addDesignToOrder(id);
    await sales.goto(`/orders/${id}`);
    await sales.getByRole('button', { name: '标记顺丰到付', exact: true }).click();
    await expect(sales.getByRole('button', { name: '取消顺丰到付', exact: true })).toBeVisible();
    await submitDraftOrderAndWait(sales);
    const before = await freight(id);
    expect(before.shipments).toEqual([{ quantity: 1000, shipping: '0.00', carton: '3.00' }]);

    await login(page, { username: E2E_USERS.owner.username, password: E2E_PASSWORD, from: '/orders' });
    const form = await previewSplit(page, id, 1, 2, 500);
    await expect(form.getByRole('status')).toContainText('地址 2：快递费 ¥ 0.00');
    await saveSplit(form, id, 2);
    expect(await freight(id)).toEqual({ ...before, shipments: [{ quantity: 500, shipping: '0.00', carton: '3.00' }, { quantity: 500, shipping: '0.00', carton: '0.00' }] });
    expect(await withDb(async db => (await db.query(`SELECT c.status::text, u.username, c."finalizedAt" IS NOT NULL AS timed
      FROM "OrderCustomerCharge" c JOIN "User" u ON u.id=c."finalizedById" WHERE c."orderId"=$1 AND c."businessKey"='SHIPMENT:2:SHIPPING_FEE'`, [id])).rows))
      .toEqual([{ status: 'WAIVED', username: E2E_USERS.owner.username, timed: true }]);
    expect(errors).toEqual([]);
  } finally { await context.close(); }
});

test('顺丰到付寄样单提交后，销售把 1 件样品分到新地址，两个地址的快递费都免收', async ({ page }) => {
  test.setTimeout(180_000);
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await login(page, { username: E2E_USERS.sales.username, password: E2E_PASSWORD, from: '/orders/new' });
  const id = await saveSampleDraftFromPage(page, '寄样品', `到付寄样分货 ${randomUUID().slice(0, 8)}`);
  await page.getByRole('button', { name: '标记顺丰到付', exact: true }).click();
  await expect(page.getByRole('button', { name: '取消顺丰到付', exact: true })).toBeVisible();
  await page.getByRole('button', { name: '提交工单', exact: true }).click();
  await page.getByRole('button', { name: '确认最新报价并提交', exact: true }).click();
  await expect.poll(async () => (await freight(id)).shipments[0]!.shipping, { timeout: 30_000 }).toBe('0.00');
  const before = await freight(id);

  const form = await previewSplit(page, id, 1, 2, 1);
  await expect(form.getByRole('status')).toContainText('地址 2：快递费 ¥ 0.00');
  await saveSplit(form, id, 2);
  expect(await freight(id)).toEqual({ ...before, shipments: [{ ...before.shipments[0]!, quantity: 1 }, { quantity: 1, shipping: '0.00', carton: '0.00' }] });
  expect(await withDb(async db => (await db.query(`SELECT c.status::text, u.username, c."finalizedAt" IS NOT NULL AS timed
    FROM "OrderCustomerCharge" c JOIN "CustomerChargeCategory" k ON k.id=c."categoryId" JOIN "User" u ON u.id=c."finalizedById" WHERE c."orderId"=$1 AND k.code='SHIPPING_FEE'`, [id])).rows))
    .toEqual(Array(2).fill({ status: 'WAIVED', username: E2E_USERS.sales.username, timed: true }));
  expect(errors).toEqual([]);
});

for (const [label, quantity, boxed] of[['2,200 件', 2200, false], ['未称重的 100 个红卡盒', 1000, true]] as const) test(`${label}标记到付再取消后快递费待核价，管理员填写后才能确认`, async ({ page, browser }) => {
  test.setTimeout(180_000);
  const errors: string[] = [];
  const context = await browser.newContext({ baseURL: test.info().project.use.baseURL });
  try {
    const sales = await context.newPage();
    for (const current of [page, sales]) current.on('pageerror', error => errors.push(error.message));
    const id = await submitOrder(sales, quantity, boxed);
    expect((await freight(id)).shipments[0]!.shipping).toBe('PENDING_AMOUNT');
    await sales.goto(`/orders/${id}`);
    await sales.getByRole('button', { name: '标记顺丰到付', exact: true }).click();
    await expect.poll(async () => (await freight(id)).shipments[0]!.shipping).toBe('0.00');
    await sales.getByRole('button', { name: '取消顺丰到付', exact: true }).click();
    await expect.poll(async () => (await freight(id)).shipments[0]!.shipping).toBe('PENDING_AMOUNT');
    await login(page, { from: '/orders' });
    await confirmPendingFreight(page, id, { 1: '28.00' }, '物流报价单');
    expect(errors).toEqual([]);
  } finally { await context.close(); }
});

test('2,200 件分两票更正重量时，留空快递费不能确认，填写实际运费和依据后才保存', async ({ page, browser }) => {
  test.setTimeout(180_000);
  const errors: string[] = [];
  const context = await browser.newContext({ baseURL: test.info().project.use.baseURL });
  try {
    const sales = await context.newPage();
    for (const current of [page, sales]) current.on('pageerror', error => errors.push(error.message));
    const id = await submitOrder(sales, 2200);
    await login(page, { from: '/orders' });
    await saveSplit(await previewSplit(page, id, 1, 2, 1100), id, 2);
    await confirmPendingFreight(page, id, { 1: '20.00', 2: '21.00' }, '物流报价单');
    const before = await freight(id);

    await page.goto(`/orders/${id}`);
    await page.getByRole('link', { name: '更正物流费用', exact: true }).click();
    const panel = page.locator('#fulfillment-pricing');
    const address = (sequence: number) => panel.getByRole('group', { name: `地址 ${sequence}`, exact: true });
    const preview = panel.getByRole('button', { name: '预览费用差额', exact: true });
    const confirm = panel.getByRole('button', { name: '确认物流费用', exact: true });
    await address(2).getByLabel('计费重量（kg）').fill('5');
    await preview.click();
    await expect(panel.getByRole('alert').getByRole('listitem')).toHaveText([1, 2].map(sequence =>
      `地址 ${sequence} 快递费仍待确认：整单总数量超过 2000 个，改走物流，运费待定；请填写实际快递费及依据`));
    await expect(panel).toContainText('待补齐费用');
    await expect(confirm).toBeDisabled();
    expect(await freight(id)).toEqual(before);

    for (const [sequence, amount] of [[1, '22.00'], [2, '24.50']] as const) {
      await address(sequence).getByLabel('实际对客快递费（元，选填）').fill(amount);
      await address(sequence).getByLabel('收费调整说明').fill('物流公司账单');
    }
    await preview.click();
    await expect(panel).toContainText('¥ 5.50');
    await confirm.click();
    await expect.poll(async () => (await freight(id)).shipments.map(row => row.shipping)).toEqual(['22.00', '24.50']);
    const after = await freight(id);
    expect(after.shipments.map(row => row.carton)).toEqual(before.shipments.map(row => row.carton));
    expect(after.total).toBe(after.details);
    expect(Number(after.total) - Number(before.total)).toBeCloseTo(5.5, 2);
    // 物流费用区换成新价格版本后收起，结果仍要看得到。
    await expect(panel).not.toHaveAttribute('open', { timeout: 30_000 });
    await expect(page.locator('#detail-pricing-tools').getByRole('status').filter({ hasText: '物流费用已确认' })).toBeInViewport();
    expect(errors).toEqual([]);
  } finally { await context.close(); }
});

/** 建单、分成两票、核对费用并安排师傅，再从详情页确认第一票发货。 */
async function shipFirstAddress(admin: Page, sales: Page, carrier: 'SF' | 'ZTO', trackingNo: string): Promise<string> {
  const id = await submitOrder(sales, 1000);
  await login(admin, { from: '/orders' });
  await saveSplit(await previewSplit(admin, id, 1, 2, 500), id, 2);
  await confirmPendingFreight(admin, id, {}, '分货后核对费用');
  await expect.poll(() => withDb(async db => (await db.query<{ pricingStatus: string }>('SELECT "pricingStatus" FROM "Order" WHERE id=$1', [id])).rows[0]!.pricingStatus)).toBe('ADMIN_CONFIRMED');
  const workerId = await withDb(async db => (await db.query<{ id: string }>('SELECT id FROM "User" WHERE username=$1', [E2E_USERS.workerHandPress!.username])).rows[0]!.id);
  await admin.goto(`/orders/${id}`);
  await admin.getByRole('link', { name: '安排生产师傅', exact: true }).first().click();
  await admin.getByRole('combobox', { name: /1,?000 个/ }).selectOption(workerId);
  await admin.getByRole('button', { name: '核对排单' }).click();
  await admin.getByRole('button', { name: '发布排单', exact: true }).click();
  await expect(admin.getByRole('region', { name: '排单结果' })).toBeVisible({ timeout: 30_000 });

  await confirmFirstShipment(admin, id, carrier, trackingNo);
  return id;
}

/** 从详情页登记第一票的物流资料并确认发货。 */
async function confirmFirstShipment(admin: Page, id: string, carrier: 'SF' | 'ZTO', trackingNo: string): Promise<void> {
  await admin.goto(`/orders/${id}`);
  const first = admin.locator('#detail-delivery-records li').filter({ has: admin.getByRole('textbox', { name: '运单号', exact: true }) }).first();
  const ship = first.getByRole('button', { name: '确认该地址已发货', exact: true });
  // 页面可交互之前填写的内容会被清空，以确认按钮可用为准。
  await expect(async () => {
    await first.getByRole('textbox', { name: '运单号', exact: true }).fill(trackingNo);
    await first.getByRole('combobox', { name: '物流公司', exact: true }).selectOption(carrier);
    await expect(ship).toBeEnabled({ timeout: 1_000 });
  }).toPass({ timeout: 30_000 });
  await ship.click();
  await admin.getByRole('alertdialog').getByRole('button', { name: '确认发货', exact: true }).click();
  await expect.poll(async () => (await logistics(id))[0]).toEqual({ carrier, tracking: trackingNo, version: 1, status: 'SHIPPED' });
  await expect(ship).toHaveCount(0);
}

const logistics = (id: string) => withDb(async db => (await db.query<{ carrier: string; tracking: string | null; version: number; status: string }>(
  'SELECT "carrierCode" AS carrier, "trackingNo" AS tracking, "registrationVersion" AS version, status::text FROM "OrderShipment" WHERE "orderId"=$1 ORDER BY sequence', [id])).rows);

/** 销售详情和打印件逐地址显示的物流公司。 */
async function expectDisplayedCarriers(sales: Page, admin: Page, id: string, detail: string[], print: string[]) {
  await sales.goto(`/orders/${id}`);
  for (const [index, carrier] of detail.entries()) {
    await expect(sales.getByRole('listitem').filter({ has: sales.getByText(`地址 ${index + 1}`, { exact: true }) }).getByText(/^快递：/)).toHaveText(`快递：${carrier}`);
  }
  await admin.goto(`/print/orders/${id}`);
  await expect(admin.locator('.ship .who')).toHaveText(print.map(carrier => new RegExp(` · ${carrier}$`)));
}

test('首票用顺丰寄付发货后，更正第二票重量不改首票的物流公司', async ({ page, browser }) => {
  test.setTimeout(240_000);
  const errors: string[] = [];
  const context = await browser.newContext({ baseURL: test.info().project.use.baseURL });
  try {
    const sales = await context.newPage();
    for (const current of [page, sales]) current.on('pageerror', error => errors.push(error.message));
    const id = await shipFirstAddress(page, sales, 'SF', 'SF-FIRST-1');
    const before = await freight(id);
    const registered = await logistics(id);

    await page.goto(`/orders/${id}`);
    await page.getByRole('link', { name: '更正物流费用', exact: true }).click();
    const panel = page.locator('#fulfillment-pricing');
    await panel.getByRole('group', { name: '地址 2', exact: true }).getByLabel('计费重量（kg）').fill('5');
    await panel.getByRole('button', { name: '预览费用差额', exact: true }).click();
    await expect(panel).toContainText('¥ 3.00');
    await panel.getByRole('button', { name: '确认物流费用', exact: true }).click();
    await expect.poll(async () => (await freight(id)).shipments.map(row => row.shipping)).toEqual(['5.80', '8.80']);
    expect(Number((await freight(id)).total) - Number(before.total)).toBeCloseTo(3, 2);
    expect(await logistics(id)).toEqual(registered);
    await expectDisplayedCarriers(sales, page, id, ['顺丰', '中通'], ['顺丰', '中通']);
    expect(errors).toEqual([]);
  } finally { await context.close(); }
});

test('缺计费重量时首票可以先发货，最后一票按提示填写重量后才能确认', async ({ page, browser }) => {
  test.setTimeout(240_000);
  const errors: string[] = [];
  const context = await browser.newContext({ baseURL: test.info().project.use.baseURL });
  try {
    const sales = await context.newPage();
    for (const current of [page, sales]) current.on('pageerror', error => errors.push(error.message));
    const id = await shipFirstAddress(page, sales, 'ZTO', 'ZT-WEIGHT-1');
    const addresses = page.locator('#detail-delivery-records li').filter({ has: page.getByRole('textbox', { name: '运单号', exact: true }) });
    const last = addresses.nth(1);
    const ship = last.getByRole('button', { name: '确认该地址已发货', exact: true });
    const register = async () => {
      await last.getByRole('textbox', { name: '运单号', exact: true }).fill('ZT-WEIGHT-2');
      await last.getByRole('combobox', { name: '物流公司', exact: true }).selectOption('ZTO');
    };
    await page.goto(`/orders/${id}`);
    await expect(addresses.nth(0)).toContainText('本地址还没有计费重量，最后一个地址确认发货前须补齐。');
    await expect(last).toContainText('地址 1、2 还没有计费重量，填写后才能确认发货');
    await register();
    await expect(ship).toBeDisabled();

    await last.getByRole('link', { name: '填写计费重量', exact: true }).click();
    const panel = page.locator('#fulfillment-pricing');
    await expect(panel.getByRole('group', { name: '地址 1', exact: true })).toBeInViewport();
    for (const sequence of [1, 2]) await panel.getByRole('group', { name: `地址 ${sequence}`, exact: true }).getByLabel('计费重量（kg）').fill('3');
    await panel.getByRole('button', { name: '预览费用差额', exact: true }).click();
    await panel.getByRole('button', { name: '确认物流费用', exact: true }).click();

    await expect(last).not.toContainText('还没有计费重量', { timeout: 30_000 });
    await register();
    await ship.click();
    await page.getByRole('alertdialog').getByRole('button', { name: '确认发货', exact: true }).click();
    await expect.poll(() => withDb(async db => (await db.query<{ status: string }>('SELECT status FROM "Order" WHERE id=$1', [id])).rows[0]!.status)).toBe('SETTLED');
    expect(errors).toEqual([]);
  } finally { await context.close(); }
});

test('首票用中通发货后销售改为到付，首票仍为中通，管理员可更正首票单号', async ({ page, browser }) => {
  test.setTimeout(240_000);
  const errors: string[] = [];
  const context = await browser.newContext({ baseURL: test.info().project.use.baseURL });
  try {
    const sales = await context.newPage();
    for (const current of [page, sales]) current.on('pageerror', error => errors.push(error.message));
    const id = await shipFirstAddress(page, sales, 'ZTO', 'ZT-FIRST-1');
    await sales.goto(`/orders/${id}`);
    await sales.getByRole('button', { name: '标记顺丰到付', exact: true }).click();
    await expect.poll(() => logistics(id)).toEqual([
      { carrier: 'ZTO', tracking: 'ZT-FIRST-1', version: 1, status: 'SHIPPED' },
      { carrier: 'SF', tracking: null, version: 0, status: 'PLANNED' },
    ]);
    await expect(sales.getByRole('button', { name: '标记顺丰到付', exact: true })).toHaveCount(0);
    await expectDisplayedCarriers(sales, page, id, ['中通', '顺丰'], ['中通', '顺丰到付']);

    await page.goto(`/orders/${id}`);
    const first = page.locator('#detail-delivery-records li').filter({ has: page.getByRole('textbox', { name: '运单号', exact: true }) }).first();
    await expect(first.getByRole('combobox', { name: '物流公司', exact: true })).toHaveValue('ZTO');
    const trackingNo = first.getByRole('textbox', { name: '运单号', exact: true });
    await trackingNo.fill('ZT-FIRST-2');
    await expect(trackingNo).toHaveValue('ZT-FIRST-2');
    await first.getByRole('button', { name: '保存物流资料', exact: true }).click();
    await expect.poll(async () => (await logistics(id))[0]).toEqual({ carrier: 'ZTO', tracking: 'ZT-FIRST-2', version: 2, status: 'SHIPPED' });
    await expect(first.getByRole('status')).toBeVisible();
    expect(errors).toEqual([]);
  } finally { await context.close(); }
});

test('到付寄样单提交后快递费为免收，管理员填写重量改为寄付，按价目计算快递费', async ({ page, browser }) => {
  test.setTimeout(180_000);
  const errors: string[] = [];
  const context = await browser.newContext({ baseURL: test.info().project.use.baseURL });
  try {
    const sales = await context.newPage();
    for (const current of [page, sales]) current.on('pageerror', error => errors.push(error.message));
    await login(sales, { username: E2E_USERS.sales.username, password: E2E_PASSWORD, from: '/orders/new' });
    const id = await saveSampleDraftFromPage(sales, '寄样品', `到付改寄付 ${randomUUID().slice(0, 8)}`);
    await sales.getByRole('button', { name: '标记顺丰到付', exact: true }).click();
    await expect(sales.getByRole('button', { name: '取消顺丰到付', exact: true })).toBeVisible();
    await sales.getByRole('button', { name: '提交工单', exact: true }).click();
    await sales.getByRole('button', { name: '确认最新报价并提交', exact: true }).click();
    const shipping = () => withDb(async db => (await db.query<{ status: string; amount: string; confirmer: string | null }>(`SELECT c.status::text, c.amount::text, u.username AS confirmer
      FROM "OrderCustomerCharge" c JOIN "CustomerChargeCategory" k ON k.id=c."categoryId" LEFT JOIN "User" u ON u.id=c."finalizedById" WHERE c."orderId"=$1 AND k.code='SHIPPING_FEE'`, [id])).rows);
    await expect.poll(shipping, { timeout: 30_000 }).toEqual([{ status: 'WAIVED', amount: '0.00', confirmer: E2E_USERS.sales.username }]);
    const before = await freight(id);

    await login(page, { from: '/orders' });
    await page.goto(`/orders/${id}`);
    await page.getByRole('link', { name: '更正物流费用', exact: true }).click();
    const panel = page.locator('#fulfillment-pricing');
    await panel.getByRole('combobox').first().selectOption('false');
    await panel.getByRole('group', { name: '地址 1', exact: true }).getByLabel('计费重量（kg）').fill('1');
    await panel.getByRole('button', { name: '预览费用差额', exact: true }).click();
    const confirm = panel.getByRole('button', { name: '确认物流费用', exact: true });
    await expect(confirm).toBeEnabled();
    await confirm.click();
    await expect.poll(async () => Number((await freight(id)).shipments[0]!.shipping)).toBeGreaterThan(0);
    const after = await freight(id);
    expect(after.shipments[0]!.carton).toBe(before.shipments[0]!.carton);
    expect(Number(after.total) - Number(before.total)).toBeCloseTo(Number(after.shipments[0]!.shipping), 2);
    expect(after.total).toBe(after.details);
    expect(errors).toEqual([]);
  } finally { await context.close(); }
});

test('打包中的寄样单改为到付后出现在待核价和待办中，确认物流费用后离开', async ({ page, browser }) => {
  test.setTimeout(180_000);
  const errors: string[] = [];
  const context = await browser.newContext({ baseURL: test.info().project.use.baseURL });
  try {
    const sales = await context.newPage();
    for (const current of [page, sales]) current.on('pageerror', error => errors.push(error.message));
    await login(sales, { username: E2E_USERS.sales.username, password: E2E_PASSWORD, from: '/orders/new' });
    const id = await saveSampleDraftFromPage(sales, '寄样品', `打包改到付 ${randomUUID().slice(0, 8)}`);
    await sales.getByRole('button', { name: '提交工单', exact: true }).click();
    await sales.getByRole('button', { name: '确认最新报价并提交', exact: true }).click();
    const order = () => withDb(async db => (await db.query<{ orderNo: string; status: string; pricing: string }>('SELECT "orderNo", status::text, "pricingStatus"::text AS pricing FROM "Order" WHERE id=$1', [id])).rows[0]!);
    await expect.poll(async () => (await order()).status, { timeout: 30_000 }).toBe('PACKING');
    const { orderNo } = await order();

    await login(page, { from: '/orders' });
    const row = page.locator(`[data-order-id="${id}"]`);
    const search = encodeURIComponent(orderNo);
    await page.goto(`/orders?queue=production&q=${search}`);
    await expect(row).toContainText('确认金额');
    await page.goto(`/orders?queue=todo&signal=pending-pricing&q=${search}`);
    await expect(row).toHaveCount(0);

    await sales.goto(`/orders/${id}`);
    await sales.getByRole('button', { name: '标记顺丰到付', exact: true }).click();
    await expect.poll(async () => (await order()).pricing).toBe('PENDING_ADMIN_CONFIRMATION');
    for (const signal of ['', '&signal=pending-pricing']) {
      await page.goto(`/orders?queue=todo${signal}&q=${search}`);
      await expect(row).toContainText('待工厂核价');
      await expect(row).toContainText('费用有变化，待管理员核价');
      await expect(row).not.toContainText('提交报价');
    }

    await page.goto(`/orders/${id}`);
    await page.getByRole('button', { name: '核对物流费用', exact: true }).click();
    const panel = page.locator('#fulfillment-pricing');
    await panel.getByRole('button', { name: '预览费用差额', exact: true }).click();
    await panel.getByRole('button', { name: '确认物流费用', exact: true }).click();
    await expect.poll(async () => (await order()).pricing).toBe('ADMIN_CONFIRMED');
    await page.goto(`/orders?queue=todo&q=${search}`);
    await expect(row).toHaveCount(0);
    expect(errors).toEqual([]);
  } finally { await context.close(); }
});

test('已确认的工单添加地址后，详情页和编辑页都引导到编辑全部收费并能完成核价', async ({ page, browser }) => {
  test.setTimeout(180_000);
  const errors: string[] = [];
  const context = await browser.newContext({ baseURL: test.info().project.use.baseURL });
  try {
    const sales = await context.newPage();
    for (const current of [page, sales]) current.on('pageerror', error => errors.push(error.message));
    const id = await submitOrder(sales, 1000);
    const pricing = () => withDb(async db => (await db.query<{ status: string; pricing: string }>('SELECT status::text, "pricingStatus"::text AS pricing FROM "Order" WHERE id=$1', [id])).rows[0]!);
    expect(await pricing()).toEqual({ status: 'CONFIRMED', pricing: 'AUTO_CONFIRMED' });

    await login(page, { from: '/orders' });
    await saveSplit(await previewSplit(page, id, 1, 2, 500), id, 2);
    expect(await pricing()).toEqual({ status: 'CONFIRMED', pricing: 'PENDING_ADMIN_CONFIRMATION' });

    await page.goto(`/orders/${id}/edit`);
    await expect(page.getByRole('button', { name: '编辑全部收费', exact: true })).toBeVisible();
    await expect(page.locator('#fulfillment-pricing')).toHaveCount(0);

    await page.goto(`/orders/${id}`);
    await expect(page.getByText('新增地址或修改内容后费用待核对', { exact: false })).toBeVisible();
    await expect(page.getByRole('button', { name: '核对物流费用', exact: true })).toHaveCount(0);
    await expect(page.locator('#fulfillment-pricing')).toHaveCount(0);
    await page.getByRole('link', { name: '编辑全部收费', exact: true }).click();
    const editor = page.locator('#admin-fee-editor');
    await editor.getByRole('button', { name: '编辑全部收费', exact: true }).click();
    await editor.getByLabel('定价依据').fill('核对新增地址费用');
    await editor.getByRole('button', { name: '保存收费', exact: true }).click();
    await expect.poll(pricing).toEqual({ status: 'CONFIRMED', pricing: 'ADMIN_CONFIRMED' });
    await expect(page.getByRole('link', { name: '编辑全部收费', exact: true })).toHaveCount(0);
    await expect(page.getByRole('link', { name: '更正物流费用', exact: true })).toBeVisible();
    const result = await freight(id);
    expect(result.total).toBe(result.details);
    expect(errors).toEqual([]);
  } finally { await context.close(); }
});

test('原样保存物流资料提示没有变化，唯一地址仍可分货', async ({ page, browser }) => {
  test.setTimeout(180_000);
  const errors: string[] = [];
  const context = await browser.newContext({ baseURL: test.info().project.use.baseURL });
  try {
    const sales = await context.newPage();
    for (const current of [page, sales]) current.on('pageerror', error => errors.push(error.message));
    const id = await submitOrder(sales, 1000);
    const before = await logistics(id);
    expect(before).toEqual([{ carrier: 'ZTO', tracking: null, version: 0, status: 'PLANNED' }]);

    await login(page, { from: '/orders' });
    await page.goto(`/orders/${id}`);
    const address = page.locator('#detail-delivery-records li').filter({ has: page.locator('summary', { hasText: '登记物流资料' }) });
    const save = address.getByRole('button', { name: '保存物流资料', exact: true });
    await expect(async () => {
      if (!await save.isVisible()) await address.locator('summary').filter({ hasText: '登记物流资料' }).click();
      await expect(save).toBeVisible({ timeout: 1_000 });
    }).toPass({ timeout: 30_000 });
    await save.click();
    await expect(address.getByText('物流资料没有变化，无需保存', { exact: true })).toBeVisible();
    await expect(save).toBeEnabled();
    expect(await logistics(id)).toEqual(before);

    await saveSplit(await previewSplit(page, id, 1, 2, 500), id, 2);
    expect((await freight(id)).shipments.map(row => row.quantity)).toEqual([500, 500]);
    expect(errors).toEqual([]);
  } finally { await context.close(); }
});

test('寄样单的快递费和纸箱费等额反向调整后，确认发货不恢复原金额', async ({ page, browser }) => {
  test.setTimeout(240_000);
  const errors: string[] = [];
  const context = await browser.newContext({ baseURL: test.info().project.use.baseURL });
  try {
    const sales = await context.newPage();
    for (const current of [page, sales]) current.on('pageerror', error => errors.push(error.message));
    await login(sales, { username: E2E_USERS.sales.username, password: E2E_PASSWORD, from: '/orders/new' });
    const id = await saveSampleDraftFromPage(sales, '寄样品', `寄样分项调整 ${randomUUID().slice(0, 8)}`);
    await sales.getByRole('button', { name: '提交工单', exact: true }).click();
    await sales.getByRole('button', { name: '确认最新报价并提交', exact: true }).click();
    await expect.poll(async () => (await freight(id)).shipments[0]!.shipping, { timeout: 30_000 }).toMatch(/^\d/);
    const quoted = await freight(id);
    const adjusted = { shipping: (Number(quoted.shipments[0]!.shipping) - 0.5).toFixed(2), carton: (Number(quoted.shipments[0]!.carton) + 0.5).toFixed(2) };

    await login(page, { from: '/orders' });
    await page.goto(`/orders/${id}#admin-fee-editor`);
    await page.getByRole('button', { name: '编辑全部收费', exact: true }).click();
    const editor = page.locator('#admin-fee-editor');
    for (const [label, amount] of [['快递费', adjusted.shipping], ['包装耗材费', adjusted.carton]]) {
      await editor.locator('[data-slot="admin-fee-row"]').filter({ has: page.getByRole('heading', { name: `地址 1 · ${label}`, exact: true }) }).getByLabel('收费金额（元）').fill(amount!);
    }
    await editor.getByLabel('定价依据').fill('客户协商运费分项');
    await editor.getByRole('button', { name: '保存收费', exact: true }).click();
    const confirmed = { ...quoted, shipments: [{ ...quoted.shipments[0]!, ...adjusted }] };
    await expect.poll(() => freight(id)).toEqual(confirmed);

    await confirmFirstShipment(page, id, 'ZTO', 'ZT-SAMPLE-1');
    expect(await freight(id)).toEqual(confirmed);
    expect(await withDb(async db => (await db.query(`SELECT status::text, "totalAmount"="settledFee" AS settled FROM "Order" WHERE id=$1`, [id])).rows)).toEqual([{ status: 'SETTLED', settled: true }]);
    expect(errors).toEqual([]);
  } finally { await context.close(); }
});

test('同一工单再次分货时，纸箱费按整单只收一次', async ({ page, browser }) => {
  test.setTimeout(180_000);
  const errors: string[] = [];
  const context = await browser.newContext({ baseURL: test.info().project.use.baseURL });
  try {
    const sales = await context.newPage();
    for (const current of [page, sales]) current.on('pageerror', error => errors.push(error.message));
    const id = await submitOrder(sales, 1000);
    await login(page, { from: '/orders' });
    await saveSplit(await previewSplit(page, id, 1, 2, 500), id, 2);
    const before = await freight(id);
    expect(before.shipments).toEqual([
      { quantity: 500, shipping: '5.80', carton: '3.00' },
      { quantity: 500, shipping: '5.80', carton: '0.00' },
    ]);

    const form = await previewSplit(page, id, 2, 3, 250);
    const preview = form.getByRole('status');
    await expect(preview).toContainText('地址 2：快递费 ¥ 4.30，纸箱费 ¥ 0.00');
    await expect(preview).toContainText('地址 3：快递费 ¥ 4.30，纸箱费 ¥ 0.00');
    await expect(preview).toContainText('差额 ¥ 2.80');
    await saveSplit(form, id, 3);

    const after = await freight(id);
    expect(after.shipments).toEqual([
      { quantity: 500, shipping: '5.80', carton: '3.00' },
      { quantity: 250, shipping: '4.30', carton: '0.00' },
      { quantity: 250, shipping: '4.30', carton: '0.00' },
    ]);
    expect(after.total).toBe(after.details);
    expect(Number(after.total) - Number(before.total)).toBeCloseTo(2.8, 2);
    expect(errors).toEqual([]);
  } finally { await context.close(); }
});

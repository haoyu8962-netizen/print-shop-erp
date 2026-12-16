import { randomUUID } from 'node:crypto';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { E2E_PASSWORD, E2E_USERS, login, openFirstOrderItemEditor, submitDraftOrderAndWait, withDb } from './_helpers';

const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aMioAAAAASUVORK5CYII=';

/** 销售从建单页创建并提交寄付广东的局部烫金工单，返回工单编号。 */
async function submitOrder(page: Page, quantity: number): Promise<string> {
  const name = `分货计费 ${randomUUID().slice(0, 8)}`;
  await login(page, { username: E2E_USERS.sales.username, password: E2E_PASSWORD, from: '/orders/new' });
  await page.route(url => url.hostname.endsWith('.aliyuncs.com'), route =>
    route.request().method() === 'PUT' ? route.abort('failed') : route.continue());
  await openFirstOrderItemEditor(page);
  const form = page.locator('[data-slot="order-form-b"]');
  await page.getByRole('textbox', { name: '工单名称', exact: true }).fill(name);
  await form.getByRole('spinbutton', { name: '数量', exact: true }).fill(String(quantity));
  await form.getByRole('spinbutton', { name: '每包数量', exact: true }).fill('10');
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
async function previewSplit(page: Page, id: string, source: number, sequence: number, quantity: number): Promise<Locator> {
  await page.goto(`/orders/${id}/edit`);
  await page.getByRole('button', { name: `添加地址 ${sequence}`, exact: true }).click();
  const form = page.getByRole('region', { name: '添加收货地址' });
  const select = form.getByLabel('从哪个地址分货');
  await select.selectOption(await select.locator('option').filter({ hasText: `地址 ${source} ·` }).getAttribute('value'));
  await form.getByLabel('收件人', { exact: true }).fill('分货收件人');
  await form.getByLabel('收货电话', { exact: true }).fill('13900139000');
  await form.getByRole('textbox', { name: '收货地址', exact: true }).fill('广东省广州市天河区测试路2号');
  await form.getByLabel('计费省份').fill('广东');
  await form.getByRole('spinbutton').fill(String(quantity));
  await form.getByRole('button', { name: '预览费用', exact: true }).click();
  await expect(form.getByRole('button', { name: '保存地址', exact: true })).toBeVisible();
  return form;
}

async function saveSplit(form: Locator, id: string, shipments: number) {
  await form.getByRole('button', { name: '保存地址', exact: true }).click();
  await expect.poll(async () => (await freight(id)).shipments.length).toBe(shipments);
}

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
    await expect(preview).toContainText('地址 2 · 快递费 ¥ 4.30 · 纸箱费 ¥ 0.00');
    await expect(preview).toContainText('地址 3 · 快递费 ¥ 4.30 · 纸箱费 ¥ 0.00');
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

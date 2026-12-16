import { randomUUID } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import { E2E_PASSWORD, E2E_USERS, login, openFirstOrderItemEditor, withDb } from './_helpers';

const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aMioAAAAASUVORK5CYII=';

/** 工单合计、报价、核价记录与收费明细逐行合计。 */
const amounts = (id: string) => withDb(async db => (await db.query<{
  status: string; total: string; quoted: string | null; confirmed: string | null; snapshot: string | null; details: string;
}>(`SELECT o.status::text, o."totalAmount"::text AS total, o."quotedFee"::text AS quoted, o."confirmedFee"::text AS confirmed,
    (SELECT (r.snapshot->'order'->>'quotedFee')::numeric(12,2)::text FROM "OrderPricingRevision" r WHERE r.id=o."quotedPricingRevisionId") AS snapshot,
    ((SELECT COALESCE(SUM(i.subtotal),0) FROM "OrderItem" i WHERE i."orderId"=o.id)
      + (SELECT COALESCE(SUM(g.subtotal),0) FROM "OrderPackagingGroup" g WHERE g."orderId"=o.id)
      + (SELECT COALESCE(SUM(c.amount),0) FROM "OrderCustomerCharge" c WHERE c."orderId"=o.id))::numeric(12,2)::text AS details
  FROM "Order" o WHERE o.id=$1`, [id])).rows[0]!);

async function addDesign(id: string) {
  // 隔离环境没有对象存储，设计图直接登记；其余写入都经过真实页面。
  await withDb(db => db.query(`INSERT INTO "OrderItemDesign" (id,"orderItemId","fileType","fileUrl","fileName","fileSize","uploadedBy")
    SELECT $1,i.id,'IMAGE',$2,'fixture.png',68,o."createdById" FROM "OrderItem" i JOIN "Order" o ON o.id=i."orderId" WHERE o.id=$3`,
  [randomUUID(), `data:image/png;base64,${png}`, id]));
}

/** 2,200 个、每包 10 个，寄付广东：已知合计 403 元，快递费待核。 */
async function createDraft(page: Page): Promise<string> {
  const name = `重提收费 ${randomUUID().slice(0, 8)}`;
  await page.route(url => url.hostname.endsWith('.aliyuncs.com'), route =>
    route.request().method() === 'PUT' ? route.abort('failed') : route.continue());
  await openFirstOrderItemEditor(page);
  const form = page.locator('[data-slot="order-form-b"]');
  await page.getByRole('textbox', { name: '工单名称', exact: true }).fill(name);
  await form.getByRole('spinbutton', { name: '数量', exact: true }).fill('2200');
  await form.getByRole('spinbutton', { name: '每包数量', exact: true }).fill('10');
  await page.getByRole('textbox', { name: '收货地址', exact: true }).fill('测试收货人 13800138000 广东省佛山市南海区测试路1号');
  await form.locator('input[type="file"]').first().setInputFiles({ name: 'fixture.png', mimeType: 'image/png', buffer: Buffer.from(png, 'base64') });
  await page.getByRole('button', { name: /^(创建并提交|提交并申请管理员终价)$/ }).click();
  await page.getByRole('dialog').getByRole('button', { name: /^(确认提交并申请核价|确认无误，提交)$/ }).click();
  await expect(page.getByRole('dialog').getByRole('button', { name: '继续完成', exact: true })).toBeVisible({ timeout: 30_000 });
  return withDb(async db => (await db.query<{ id: string }>('SELECT id FROM "Order" WHERE "customName"=$1', [name])).rows[0]!.id);
}

async function submitAtLatestQuote(page: Page, id: string, total: string) {
  await page.goto(`/orders/${id}`);
  await page.getByRole('button', { name: '提交工单', exact: true }).click();
  const confirm = page.getByRole('button', { name: '确认最新报价并提交', exact: true });
  await expect(confirm).toBeVisible();
  await expect(page.getByRole('status').filter({ hasText: /最新合计|已知合计/ })).toContainText(total);
  await confirm.click();
}

async function addChargeAndReject(page: Page, id: string) {
  await page.goto(`/orders/${id}`);
  const pricing = page.locator('#detail-pricing-tools');
  if (await pricing.getAttribute('open') === null) await pricing.locator(':scope > summary').click();
  await pricing.locator('summary').filter({ hasText: '添加整单费用' }).click();
  await pricing.getByLabel('费用类型').last().selectOption('OTHER_PACKAGING_FEE');
  await pricing.getByLabel('整单费用金额').last().fill('30');
  await pricing.getByLabel('收费说明', { exact: true }).last().fill('特殊包装');
  await pricing.getByLabel('原因', { exact: true }).last().fill('客户要求加固');
  await pricing.getByRole('button', { name: '添加费用', exact: true }).click();
  await expect.poll(async () => (await amounts(id)).total).toBe('433.00');

  await page.goto(`/orders/${id}`);
  const panel = page.locator('[data-slot="admin-order-decision-panel"]');
  await panel.getByRole('button', { name: '驳回', exact: true }).click();
  await panel.getByRole('textbox', { name: '裁决说明', exact: true }).fill('设计图需重新确认');
  await panel.getByRole('button', { name: '确认驳回工单', exact: true }).click();
  await page.getByRole('alertdialog').getByRole('button', { name: '确认驳回工单', exact: true }).click();
  await expect.poll(async () => (await amounts(id)).status).toBe('REJECTED');
}

for (const delivery of ['到付', '寄付'] as const) {
  test(`含 30 元附加费的工单驳回后以${delivery}重提，确认金额、合计与明细一致`, async ({ page, browser }) => {
    test.setTimeout(240_000);
    const errors: string[] = [];
    const context = await browser.newContext({ baseURL: test.info().project.use.baseURL });
    try {
      const sales = await context.newPage();
      for (const current of [page, sales]) current.on('pageerror', error => errors.push(error.message));
      await login(sales, { username: E2E_USERS.sales.username, password: E2E_PASSWORD, from: '/orders/new' });
      const id = await createDraft(sales);
      await addDesign(id);
      await submitAtLatestQuote(sales, id, '403.00');
      await expect.poll(async () => await amounts(id)).toMatchObject({ status: 'PENDING_FACTORY', total: '403.00', details: '403.00' });
      await login(page, { from: '/orders' });
      await addChargeAndReject(page, id);

      if (delivery === '到付') {
        await sales.goto(`/orders/${id}`);
        await sales.getByRole('button', { name: '标记顺丰到付', exact: true }).click();
        await expect(sales.getByRole('button', { name: '取消顺丰到付', exact: true })).toBeVisible();
        await submitAtLatestQuote(sales, id, '433.00');
        await expect.poll(() => amounts(id)).toEqual({ status: 'CONFIRMED', total: '433.00', quoted: '433.00', confirmed: '433.00', snapshot: '433.00', details: '433.00' });
      } else {
        await submitAtLatestQuote(sales, id, '433.00');
        await expect.poll(() => amounts(id)).toEqual({ status: 'PENDING_FACTORY', total: '433.00', quoted: '433.00', confirmed: null, snapshot: '433.00', details: '433.00' });
        // 页面已停在该工单，只改锚点不会重新加载，须刷新才能看到重提后的状态。
        await page.reload();
        await page.getByRole('button', { name: '编辑全部收费', exact: true }).click();
        const editor = page.locator('#admin-fee-editor');
        await editor.locator('div.rounded-lg').filter({ has: page.getByRole('heading', { name: '地址 1 · 快递费', exact: true }) })
          .getByLabel('收费金额（元）').fill('12');
        await editor.getByLabel('定价依据').fill('核定快递费');
        await expect(editor).toContainText('445.00');
        await editor.getByRole('button', { name: '保存收费', exact: true }).click();
        await expect.poll(() => amounts(id)).toMatchObject({ status: 'CONFIRMED', total: '445.00', confirmed: '445.00', details: '445.00' });
      }
      await page.goto(`/orders/production?ids=${id}`);
      await expect(page.getByRole('combobox', { name: /局部烫金 · 2200 个/ })).toBeVisible();
      await expect(page.getByText('费用明细与工单合计不一致')).toHaveCount(0);
      expect(errors).toEqual([]);
    } finally { await context.close(); }
  });
}

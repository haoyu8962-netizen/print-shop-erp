import { randomUUID } from 'node:crypto';
import { expect, type Page } from '@playwright/test';
import { openFirstOrderItemEditor, withDb } from './_helpers';

const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aMioAAAAASUVORK5CYII=';

/** 隔离环境没有对象存储，每款设计图直接登记；其余写入都经过真实页面。 */
export async function addDesignToOrder(id: string): Promise<void> {
  await withDb(db => db.query(`INSERT INTO "OrderItemDesign" (id,"orderItemId","fileType","fileUrl","fileName","fileSize","uploadedBy")
    SELECT $1::text || '-' || i.sequence,i.id,'IMAGE',$2,'fixture.png',68,o."createdById" FROM "OrderItem" i JOIN "Order" o ON o.id=i."orderId" WHERE o.id=$3`,
  [randomUUID(), `data:image/png;base64,${png}`, id]));
}

/**
 * 外部销售在 `/orders/new` 建立普通工单，寄付广东、每包 10 个。设计图上传失败后工单保留为草稿，
 * 与网络中断时用户留下的草稿一致。
 */
export async function createStandardDraftFromPage(page: Page, name: string, quantity: number): Promise<string> {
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
  return withDb(async db => (await db.query<{ id: string }>('SELECT id FROM "Order" WHERE "customName"=$1', [name])).rows[0]!.id);
}

/** 外部销售在 `/orders/new` 保存寄样或打样草稿，收件省份为广东。 */
export async function saveSampleDraftFromPage(page: Page, purpose: '寄样品' | '打样', name: string): Promise<string> {
  await page.getByRole('button', { name: purpose, exact: true }).click();
  if (purpose === '寄样品') {
    await page.getByLabel('样品名称').fill(name);
    await page.getByLabel('样品数量').fill('2');
  } else {
    await page.getByRole('spinbutton', { name: '数量', exact: true }).fill('1000');
  }
  await page.getByLabel('收货人', { exact: true }).fill('草稿验收');
  await page.getByLabel('手机号', { exact: true }).fill('13800000000');
  await page.getByLabel('收件省份').selectOption('广东');
  await page.getByLabel('收货地址', { exact: true }).fill('广东省佛山市测试路1号');
  await page.getByRole('button', { name: '核对费用', exact: true }).click();
  const save = page.getByRole('button', { name: '保存工单', exact: true });
  await expect(save).toBeEnabled({ timeout: 30_000 });
  await save.click();
  await page.getByRole('button', { name: '查看已保存工单', exact: true }).click();
  await page.waitForURL(/\/orders\/(?!new$)[a-z0-9]+$/);
  return page.url().split('/').pop()!;
}

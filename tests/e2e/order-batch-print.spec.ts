import { expect, test } from '@playwright/test';
import sharp from 'sharp';
import { E2E_PASSWORD, E2E_USERS, login, uniqueSuffix, withDb } from './_helpers';

/** 按给定状态各建一张单款工单，带一张图稿；名称共用前缀，便于在列表里只筛出这几张。 */
async function seedOrders(prefix: string, statuses: string[]) {
  const image = await sharp({ create: { width: 64, height: 64, channels: 3, background: 'white' } }).png().toBuffer();
  const imageUrl = `data:image/png;base64,${image.toString('base64')}`;
  return withDb(async (db) => {
    const users = (await db.query<{ id: string; username: string }>(
      'SELECT id, username FROM "User" WHERE username = ANY($1::text[])',
      [[E2E_USERS.owner.username, E2E_USERS.sales.username]],
    )).rows;
    const owner = users.find((user) => user.username === E2E_USERS.owner.username)!.id;
    const sales = users.find((user) => user.username === E2E_USERS.sales.username)!.id;
    const orders: Array<{ id: string; orderNo: string; status: string }> = [];
    for (const [index, status] of statuses.entries()) {
      const id = `${prefix}-${index + 1}`;
      const orderNo = `${prefix.toUpperCase()}-${index + 1}`;
      await db.query(
        `INSERT INTO "Order" (id, "orderNo", "submitterId", "submitterRole", "settlementType", "createdById", status,
           "isUrgent", "customName", "receiverName", "receiverPhone", "receiverAddress", "isSfCollect", "promisedDate",
           "totalAmount", "submittedAt", "createdAt", "updatedAt")
         VALUES ($1, $2, $3, 'SALES'::"Role", 'EXTERNAL_SALES'::"OrderSettlementType", $4, $5::"OrderStatus",
           FALSE, $6, '批量打印收货人', '13800138000', '佛山市南海区测试路 9 号', FALSE, DATE '2026-12-30',
           0, now() AT TIME ZONE 'UTC', now() AT TIME ZONE 'UTC', now() AT TIME ZONE 'UTC')`,
        [id, orderNo, sales, owner, status, `${prefix} 批量打印 ${index + 1}`],
      );
      await db.query(
        `INSERT INTO "OrderItem" (id, "orderId", sequence, fig, name, "pricingRoute", "productStructure", specification,
           "paperType", quantity, "foilColors", "foilTechnique", "isDoubleSided", "isDoubleColor", crafts, "createdAt", "updatedAt")
         VALUES ($1, $2, 1, 1, '批量打印款', 'CUSTOM_SINGLE_FLAT_FOIL'::"OrderItemPricingRoute", 'STANDARD_ENVELOPE'::"OrderProductStructure",
           '9cm × 17cm', '珠光纸', 1000, ARRAY['哑金']::text[], 'FLAT'::"OrderFoilTechnique", FALSE, FALSE, ARRAY[]::text[], now(), now())`,
        [`${id}-item`, id],
      );
      await db.query(
        `INSERT INTO "OrderItemDesign" (id, "orderItemId", "fileType", "fileUrl", "fileName", "fileSize", "uploadedBy")
         VALUES ($1, $2, 'IMAGE'::"DesignFileType", $3, 'fixture.png', 200, $4)`,
        [`${id}-design`, `${id}-item`, imageUrl, owner],
      );
      orders.push({ id, orderNo, status });
    }
    return orders;
  });
}

async function queuedJobsFor(orderIds: string[]) {
  return withDb(async (db) => Number((await db.query<{ count: string }>(
    `SELECT count(*) FROM "BackgroundJob" WHERE type = 'ORDER_BATCH_PDF'
       AND EXISTS (SELECT 1 FROM jsonb_array_elements(payload->'orders') o WHERE o->>'id' = ANY($1::text[]))`,
    [orderIds],
  )).rows[0]!.count));
}

test.describe('批量打印入队前核对能否记为已打印', () => {
  test.describe.configure({ timeout: 120_000 });

  test('混入尚未下发的工单时逐单说明原因，不生成打印文件', async ({ page }) => {
    const prefix = `e2e-bp-${uniqueSuffix()}`;
    const orders = await seedOrders(prefix, ['RELEASED', 'SUBMITTED']);
    await login(page, { from: `/orders?queue=all&q=${prefix}`, username: E2E_USERS.owner.username, password: E2E_PASSWORD });
    await page.goto(`/orders?queue=all&q=${prefix}`);
    await page.getByRole('checkbox', { name: '选择本页 2 项工单' }).click();
    await page.getByRole('button', { name: '打印所选（2）' }).click();
    const issue = page.getByRole('listitem').filter({ hasText: '不在生产中' });
    await expect(issue).toHaveCount(1);
    await expect(issue).toContainText(orders[1]!.orderNo);
    await expect(issue).toContainText('待完善');
    await expect(page.getByRole('button', { name: '下载 PDF' })).toHaveCount(0);
    expect(await queuedJobsFor(orders.map((order) => order.id))).toBe(0);
  });

  test('已发货的工单同样逐单说明；只选生产中的工单时正常排队生成', async ({ page }) => {
    const prefix = `e2e-bp-${uniqueSuffix()}`;
    const orders = await seedOrders(prefix, ['SHIPPED', 'RELEASED']);
    await login(page, { from: `/orders?queue=all&q=${prefix}`, username: E2E_USERS.owner.username, password: E2E_PASSWORD });
    await page.goto(`/orders?queue=all&q=${prefix}`);
    await page.getByRole('checkbox', { name: '选择本页 2 项工单' }).click();
    await page.getByRole('button', { name: '打印所选（2）' }).click();
    const issue = page.getByRole('listitem').filter({ hasText: '不在生产中' });
    await expect(issue).toContainText(orders[0]!.orderNo);
    await expect(issue).toContainText('已发货');
    expect(await queuedJobsFor(orders.map((order) => order.id))).toBe(0);

    await page.getByRole('checkbox', { name: new RegExp(`选择工单 .*${orders[0]!.orderNo}`) }).click();
    await page.getByRole('button', { name: '打印所选（1）' }).click();
    await expect(page.getByRole('status').filter({ hasText: /已生成 \d+ \/ 1 单/ })).toBeVisible();
    await expect(page.getByRole('listitem').filter({ hasText: '不在生产中' })).toHaveCount(0);
    await expect.poll(() => queuedJobsFor([orders[1]!.id])).toBe(1);
  });
});

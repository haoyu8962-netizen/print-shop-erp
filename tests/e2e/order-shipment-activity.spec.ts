import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { E2E_PASSWORD, E2E_USERS, getUserIdByUsername, login, withDb } from './_helpers';

/** 两个地址的外部销售草稿。 */
async function seedTwoAddressDraft(): Promise<string> {
  const id = `e2e-shipment-activity-${randomUUID()}`;
  const sales = await getUserIdByUsername(E2E_USERS.sales.username);
  await withDb(async (db) => {
    await db.query(
      `INSERT INTO "Order" (id,"orderNo","submitterId","submitterRole","createdById","settlementType",status,"customName","receiverName","receiverPhone","receiverAddress","updatedAt")
       VALUES ($1,$1,$2,'SALES',$2,'EXTERNAL_SALES','DRAFT','收件信息动态回归','第一收件人','13800138000','广东省佛山市测试路1号',NOW())`, [id, sales]);
    await db.query(
      `INSERT INTO "OrderItem" (id,"orderId",sequence,name,"pricingRoute","productStructure","paperType","paperWeightGsm",quantity,crafts,"foilTechnique",subtotal,"updatedAt")
       VALUES ($1,$2,1,'收件信息测试款','STOCK_BLANK','STANDARD_ENVELOPE','珠光艳闪',160,1000,ARRAY[]::text[],'FLAT',0,NOW())`, [`${id}-item`, id]);
    for (const [sequence, name, phone, address] of [[1, '第一收件人', '13800138000', '广东省佛山市测试路1号'], [2, '第二收件人', '13900139000', '广东省广州市测试路2号']] as const) {
      await db.query(
        `INSERT INTO "OrderShipment" (id,"orderId",sequence,"receiverName","receiverPhone","receiverAddress","destinationProvince","carrierCode","updatedAt")
         VALUES ($1,$2,$3,$4,$5,$6,'广东','ZTO',NOW())`, [`${id}-${sequence}`, id, sequence, name, phone, address]);
      await db.query('INSERT INTO "OrderShipmentLine" (id,"shipmentId","orderItemId",quantity) VALUES ($1,$2,$3,500)', [`${id}-line-${sequence}`, `${id}-${sequence}`, `${id}-item`]);
    }
  });
  return id;
}

test('销售只更正第二票收件信息后，管理员的工单动态列出地址序号和更正前后的内容', async ({ page }) => {
  test.setTimeout(150_000);
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const id = await seedTwoAddressDraft();
  await login(page, { username: E2E_USERS.sales.username, password: E2E_PASSWORD, from: `/orders/${id}/edit` });
  const second = page.getByRole('group', { name: '第 2 票', exact: true });
  const name = second.getByLabel('收件人', { exact: true });
  await expect.poll(() => name.evaluate((input) => Object.keys(input).some((key) => key.startsWith('__reactProps$'))), { timeout: 30_000 }).toBe(true);
  await name.fill('更正后的收件人');
  await second.getByLabel('收货电话', { exact: true }).fill('13700137000');
  await page.getByRole('button', { name: '保存', exact: true }).click();
  await expect.poll(() => withDb(async (db) => (await db.query(
    'SELECT sequence, "receiverName", "receiverPhone" FROM "OrderShipment" WHERE "orderId"=$1 ORDER BY sequence', [id])).rows), { timeout: 20_000 }).toEqual([
    { sequence: 1, receiverName: '第一收件人', receiverPhone: '13800138000' },
    { sequence: 2, receiverName: '更正后的收件人', receiverPhone: '13700137000' },
  ]);
  const logs = await withDb(async (db) => (await db.query<{ changedFields: object }>(
    `SELECT "changedFields" FROM "OrderLog" WHERE "orderId"=$1 AND action='UPDATE'`, [id])).rows);
  expect(logs.map((log) => Object.keys(log.changedFields))).toEqual([['shipments']]);

  // 等销售保存后的详情页稳定再切换账号。
  await page.waitForURL((url) => url.pathname === `/orders/${id}`, { timeout: 30_000 });
  await expect(page.getByText('更正后的收件人', { exact: false }).first()).toBeVisible();
  await page.context().clearCookies();
  await login(page, { username: E2E_USERS.owner.username, password: E2E_PASSWORD, from: `/orders/${id}` });
  const activity = page.getByRole('region', { name: '操作事件', exact: true });
  await expect(activity).toBeVisible({ timeout: 30_000 });
  const event = activity.getByRole('article').filter({ has: page.getByRole('heading', { name: '编辑', exact: true }) });
  await expect(event).toHaveCount(1);
  await event.getByText('查看变更详情', { exact: false }).click();
  await expect(event.locator('dt')).toHaveText(['地址 2 收货人', '地址 2 收货电话']);
  await expect(event.locator('dd')).toHaveText(['第二收件人→更正后的收件人', '13900139000→13700137000']);
  await expect(event.getByText('部分历史变更详情暂无法展示')).toHaveCount(0);
  await expect(event).not.toContainText(id);
  expect(errors).toEqual([]);
});

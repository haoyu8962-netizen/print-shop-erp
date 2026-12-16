import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { addDesignToOrder } from './_order-draft';
import { E2E_PASSWORD, E2E_USERS, login, withDb } from './_helpers';

test('销售提交管理员议价 120 元的草稿，详情页的核价确认人仍是管理员', async ({ page }) => {
  test.setTimeout(180_000);
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  const name = `议价确认人 ${randomUUID().slice(0, 8)}`;
  await login(page, { username: E2E_USERS.owner.username, password: E2E_PASSWORD, from: '/orders/new' });
  await page.getByLabel('关联外部销售').selectOption({ label: 'E2E 销售 · e2e-sales' });
  await page.getByRole('textbox', { name: '工单名称', exact: true }).fill(name);
  await page.getByRole('textbox', { name: '收货地址', exact: true }).fill('张先生 13800138000 广东省佛山市南海区测试路1号');
  const processing = page.getByRole('group', { name: '款式加工费', exact: true });
  await processing.getByRole('button', { name: '人工定价', exact: true }).click();
  await processing.getByLabel('本款加工费（元）').fill('120');
  await processing.getByLabel('定价原因').fill('客户协议加工价');
  await page.getByRole('button', { name: '保存草稿', exact: true }).click();
  await page.waitForURL(/\/orders\/(?!new\b)[a-z0-9]+$/, { timeout: 45_000 });
  const id = page.url().split('/').pop()!;
  await addDesignToOrder(id);

  await page.context().clearCookies();
  await login(page, { username: E2E_USERS.sales.username, password: E2E_PASSWORD, from: `/orders/${id}` });
  await page.getByRole('button', { name: '提交工单', exact: true }).click();
  await page.getByRole('button', { name: '确认最新报价并提交', exact: true }).click();
  const saved = () => withDb(async db => (await db.query<{ status: string; pricing: string; confirmer: string | null; sameTime: boolean; subtotal: string; submitters: string[] }>(
    `SELECT o.status::text, o."pricingStatus"::text AS pricing, u.username AS confirmer, i.subtotal::text,
      o."pricingConfirmedAt" = (i."pricingSnapshot"->'confirmation'->>'confirmedAt')::timestamptz AT TIME ZONE 'UTC' AS "sameTime",
      ARRAY(SELECT DISTINCT c.username::text FROM "OrderPricingRevision" r JOIN "User" c ON c.id=r."createdById" WHERE r."orderId"=o.id) AS submitters
     FROM "Order" o JOIN "OrderItem" i ON i."orderId"=o.id LEFT JOIN "User" u ON u.id=o."pricingConfirmedById" WHERE o.id=$1`, [id])).rows[0]!);
  await expect.poll(async () => (await saved()).status).not.toBe('DRAFT');
  expect(await saved()).toMatchObject({ pricing: 'ADMIN_CONFIRMED', confirmer: E2E_USERS.owner.username, sameTime: true, subtotal: '120.00', submitters: [E2E_USERS.sales.username] });

  await page.context().clearCookies();
  await login(page, { username: E2E_USERS.owner.username, password: E2E_PASSWORD, from: `/orders/${id}` });
  await expect(page.locator('dt', { hasText: /^确认人$/ }).locator('xpath=following-sibling::dd')).toHaveText('E2E 管理员');
  expect(errors).toEqual([]);
});

import { expect, test } from '@playwright/test';
import { createSubmittedOrderAsAdmin, E2E_PASSWORD, E2E_USERS, login, uniqueSuffix, withDb } from './_helpers';

const readPlate = (orderId: string) => withDb(async (db) => (await db.query<{ unitPrice: string; amount: string; chargeUnitPrice: string; chargeAmount: string }>(
  `SELECT d."unitPrice"::text, d.amount::text, c."unitPrice"::numeric(12,2)::text AS "chargeUnitPrice", c.amount::text AS "chargeAmount"
     FROM "OrderItemPlateDetail" d JOIN "OrderItem" i ON i.id=d."orderItemId"
     LEFT JOIN "OrderCustomerCharge" c ON c."orderId"=i."orderId" AND c."businessKey"='PLATE_DETAIL:'||d.id
    WHERE i."orderId"=$1`, [orderId])).rows);

test('制版单价超过可保存范围时说明上限并保留输入，改到上限即可保存', async ({ page }) => {
  test.setTimeout(180_000);
  await login(page, { username: E2E_USERS.owner.username, password: E2E_PASSWORD, from: '/orders/new' });
  const orderId = await createSubmittedOrderAsAdmin(page, `制版单价 ${uniqueSuffix()}`);
  // 准备工单时会刷新页面，WebKit 把中断的请求也报告为页面错误，因此从填写制版费开始记录。
  const pageErrors: string[] = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));

  const fees = page.locator('#commercial-fees');
  const add = fees.locator('details').filter({ has: page.locator('summary', { hasText: '添加制版明细' }) });
  await add.locator(':scope > summary').click();
  await add.getByRole('textbox', { name: '制版名称', exact: true }).fill('烫金版');
  const unitPrice = add.getByRole('textbox', { name: '单价（元）', exact: true });
  await unitPrice.fill('100000000.00');
  await add.getByRole('button', { name: '添加制版明细', exact: true }).click();
  await expect(add.getByRole('alert')).toHaveText('制版单价不能超过 99,999,999.99 元');
  await expect(unitPrice).toHaveValue('100000000.00');
  expect(await readPlate(orderId)).toEqual([]);

  await unitPrice.fill('99999999.99');
  await add.getByRole('button', { name: '添加制版明细', exact: true }).click();
  await expect.poll(() => readPlate(orderId)).toEqual([
    { unitPrice: '99999999.99', amount: '99999999.99', chargeUnitPrice: '99999999.99', chargeAmount: '99999999.99' },
  ]);
  expect(pageErrors).toEqual([]);
});

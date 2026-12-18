import { expect, test } from '@playwright/test';
import { E2E_PASSWORD, E2E_USERS, getUserIdByUsername, login, withDb } from './_helpers';

/** 同一销售的已结算工单：收费单、免费重做单、按 0 元取消的免费重做单。 */
async function seedSettledOrders() {
  const prefix = `e2e-unbilled-${crypto.randomUUID()}`;
  const [salesId, adminId] = [await getUserIdByUsername(E2E_USERS.sales.username), await getUserIdByUsername(E2E_USERS.owner.username)];
  const charged = `${prefix}-charged`;
  await withDb(async (db) => {
    for (const row of [
      { id: charged, name: '收费结算', free: false, status: 'SETTLED', fee: '88.00' },
      { id: `${prefix}-rework`, name: '免费重做', free: true, status: 'SETTLED', fee: '0.00' },
      { id: `${prefix}-cancelled`, name: '重做取消', free: true, status: 'CANCELLED', fee: '0.00' },
    ]) {
      await db.query(
        `INSERT INTO "Order" (id,"orderNo","customName","submitterId","submitterRole","createdById",kind,"billingMode","settlementType",
           "sourceOrderId","reworkCause","reworkReason",status,"totalAmount","processingAmount","confirmedFee","settledFee","settlementContractVersion","settledAt",
           "pricingStatus","pricingConfirmedAt","submittedAt","createdAt","updatedAt")
         SELECT $1,$1,$2,u.id,u.role,u.id,CASE WHEN $3::boolean THEN 'REWORK' ELSE 'NORMAL' END::"OrderKind",
           CASE WHEN $3 THEN 'NO_CHARGE' ELSE 'CHARGE' END::"OrderBillingMode",CASE WHEN $3 THEN 'NO_CHARGE' ELSE 'EXTERNAL_SALES' END::"OrderSettlementType",
           CASE WHEN $3 THEN $4 END,CASE WHEN $3 THEN 'QUALITY' END::"ReworkCause",CASE WHEN $3 THEN '印刷质量问题' END,
           $5::"OrderStatus",$6::numeric,$6::numeric,CASE WHEN $3 THEN NULL ELSE $6::numeric END,$6::numeric,2,now() AT TIME ZONE 'UTC',
           'AUTO_CONFIRMED',now() AT TIME ZONE 'UTC',now() AT TIME ZONE 'UTC',now() AT TIME ZONE 'UTC',now() AT TIME ZONE 'UTC'
         FROM "User" u WHERE u.id=$7`,
        [row.id, row.name, row.free, charged, row.status, row.fee, row.free ? adminId : salesId],
      );
    }
  });
  return prefix;
}

test('免费重做结算后不标记未出账，与“仅未出账”筛选结果一致', async ({ page }) => {
  test.setTimeout(120_000);
  const prefix = await seedSettledOrders();
  await login(page, { username: E2E_USERS.owner.username, password: E2E_PASSWORD, from: `/orders?queue=all&q=${prefix}` });
  const rows = page.getByRole('list', { name: '管理端工单列表', exact: true }).locator(':scope > li');
  await expect(rows).toHaveCount(3);
  await expect(rows.filter({ hasText: '收费结算' })).toContainText('未出账');
  for (const name of ['免费重做', '重做取消']) {
    await expect(rows.filter({ hasText: name })).toContainText('0.00');
    await expect(rows.filter({ hasText: name })).not.toContainText('未出账');
  }

  await page.goto(`/orders?queue=all&unbilled=yes&q=${prefix}`);
  await expect(rows).toHaveCount(1);
  await expect(rows).toContainText('收费结算');
  await expect(rows).toContainText('未出账');
});

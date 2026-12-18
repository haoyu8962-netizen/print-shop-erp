import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { E2E_PASSWORD, E2E_USERS, login, withDb } from './_helpers';
import { expectReadableAcrossThemes } from './_viewport-themes';

/** 分货后共 14 盒、原议定每盒 2.30 元的红卡盒包装组，待管理员重新核价。 */
async function seedBoxOrderNeedingPrice(): Promise<string> {
  return withDb(async (db) => {
    const id = `e2e-box-price-${randomUUID()}`;
    const user = await db.query<{ id: string }>('SELECT id FROM "User" WHERE username=$1', [E2E_USERS.sales.username]);
    await db.query('BEGIN');
    try {
      await db.query(`INSERT INTO "Order" (id,"orderNo","submitterId","submitterRole","createdById","settlementType",status,"pricingStatus","customName","receiverAddress","receiverPhone","processingAmount","packagingAmount","totalAmount","submittedAt","createdAt","updatedAt")
        VALUES ($1,$1,$2,'SALES',$2,'EXTERNAL_SALES','PENDING_FACTORY','PENDING_ADMIN_CONFIRMATION','盒价核对','广东省广州市测试路','13800000000',46.34,32.20,46.34,now() AT TIME ZONE 'UTC',now() AT TIME ZONE 'UTC',now() AT TIME ZONE 'UTC')`, [id, user.rows[0]!.id]);
      await db.query(`INSERT INTO "OrderItem" (id,"orderId",sequence,fig,name,"pricingRoute","productStructure",craft,"foilTechnique",quantity,"hasLocalFoil","frontFoilColors","backFoilColors","foilColors",crafts,"unitPrice","subtotal","createdAt","updatedAt")
        VALUES ($1,$2,1,1,'盒装红包','STOCK_BLANK','STANDARD_ENVELOPE','PARTIAL','FLAT',140,true,ARRAY['亚金'],ARRAY[]::text[],ARRAY['亚金'],ARRAY[]::text[],0.1010,14.14,NOW(),NOW())`, [`${id}-item`, id]);
      await db.query(`INSERT INTO "OrderPackagingGroup" (id,"orderId",sequence,mode,"actualBagCount","unitPrice",subtotal,"pricingSnapshot","createdAt","updatedAt")
        VALUES ($1,$2,1,'BOX_RED_CARD',14,2.3000,32.20,$3::jsonb,NOW(),NOW())`,
      [`${id}-pack`, id, JSON.stringify({ status: 'MANUAL_PRICING_REQUIRED', errors: ['分货后盒数变化，议定盒价需重新确认'], actual: { amount: '32.20' } })]);
      await db.query(`INSERT INTO "OrderPackagingGroupLine" (id,"orderId","packagingGroupId","orderItemId","unitsPerBag") VALUES ($1,$2,$3,$4,10)`, [`${id}-line`, id, `${id}-pack`, `${id}-item`]);
      await db.query('COMMIT');
    } catch (error) { await db.query('ROLLBACK'); throw error; }
    return id;
  });
}

const packaging = (id: string) => withDb(async db => (await db.query<{ unit: string; subtotal: string; packaging: string }>(
  `SELECT g."unitPrice"::text AS unit, g.subtotal::text AS subtotal, o."packagingAmount"::text AS packaging
   FROM "OrderPackagingGroup" g JOIN "Order" o ON o.id=g."orderId" WHERE g."orderId"=$1`, [id])).rows[0]!);

test('人工核价改每盒单价时，包装费小计按实际盒数即时计算，与保存结果一致', async ({ page }) => {
  test.setTimeout(120_000);
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  const id = await seedBoxOrderNeedingPrice();
  await login(page, { from: `/orders/${id}`, username: E2E_USERS.owner!.username, password: E2E_PASSWORD });
  await expect(page.getByRole('heading', { level: 1, name: '盒价核对', exact: true })).toBeVisible({ timeout: 30_000 });
  await page.getByRole('button', { name: '录入人工核价', exact: true }).click();
  const review = page.locator('[data-slot="order-pricing-review"]').first();
  const group = review.locator(`[id="pricing-review-packaging-${id}-pack"]`);
  const unit = group.getByRole('textbox', { name: '每盒包装费（元）', exact: true });
  await expect(unit).toHaveValue('2.3000');
  await unit.fill('3.0000');
  await unit.blur();
  const subtotal = group.locator('[data-slot="packaging-subtotal"]');
  await expect(subtotal).toHaveText('42.00');
  await expect(group).toContainText('按 14 盒计算；原小计 32.20');
  await expectReadableAcrossThemes(page, `[id="pricing-review-packaging-${id}-pack"]`, 'packaging-subtotal');
  await unit.fill('3.00005');
  await expect(subtotal).toHaveText('请填写最多 4 位小数的单价');
  await unit.fill('3.0000');
  await group.getByRole('textbox', { name: '定价依据', exact: true }).fill('分货后按 14 盒重新议定');
  await review.getByRole('button', { name: '确认工厂核价', exact: true }).click();
  await expect.poll(() => packaging(id), { timeout: 30_000 }).toEqual({ unit: '3.0000', subtotal: '42.00', packaging: '42.00' });
  expect(errors).toEqual([]);
});

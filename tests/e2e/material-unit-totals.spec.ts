import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { E2E_PASSWORD, E2E_USERS, login } from './_helpers';
import { assertSupplyChainIsolation, withSupplyChainDb } from './_supply-chain-fixtures';

test.beforeEach(assertSupplyChainIsolation);

/** 同一库位放两种按「个」计的物料和一种按「箱」计的物料，各有库存 20。 */
async function seedUnitMaterials() {
  const suffix = randomUUID().slice(0, 8);
  const warehouseId = `e2e-unit-warehouse-${suffix}`;
  const locationId = `e2e-unit-location-${suffix}`;
  const materials = [
    { id: `e2e-unit-a-${suffix}`, name: `单位物料甲${suffix}`, unit: '个' },
    { id: `e2e-unit-b-${suffix}`, name: `单位物料乙${suffix}`, unit: '箱' },
    { id: `e2e-unit-c-${suffix}`, name: `单位物料丙${suffix}`, unit: '个' },
  ];
  await withSupplyChainDb(async (db) => {
    await db.query('INSERT INTO "Warehouse" (id,code,name,"updatedAt") VALUES ($1,$2,$3,NOW())', [warehouseId, `E2E-UNIT-${suffix}`, `单位仓${suffix}`]);
    await db.query('INSERT INTO "WarehouseLocation" (id,"warehouseId",code,name,"updatedAt") VALUES ($1,$2,\'A01\',\'一号架\',NOW())', [locationId, warehouseId]);
    for (const [index, material] of materials.entries()) {
      await db.query('INSERT INTO "Material" (id,code,name,category,unit,"updatedAt") VALUES ($1,$2,$3,\'OTHER\',$4,NOW())', [material.id, `E2E-UNIT-${index}-${suffix}`, material.name, material.unit]);
      await db.query('INSERT INTO "MaterialLocationStock" (id,"materialId","warehouseId","locationId","currentStock","updatedAt") VALUES ($1,$2,$3,$4,20,NOW())', [`mls-${material.id}`, material.id, warehouseId, locationId]);
    }
  });
  return { suffix, warehouseId, locationId, materials };
}

test('盘点页的盘盈和盘亏合计按计量单位分别显示，过账后各物料库存正确', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const { suffix, materials } = await seedUnitMaterials();
  const [first, second] = materials;
  await login(page, { username: E2E_USERS.owner.username, password: E2E_PASSWORD, from: '/owner/materials/count' });
  await expect(page.getByRole('heading', { name: '库存盘点', exact: true })).toBeVisible();
  await page.getByRole('textbox', { name: '搜索盘点物料' }).fill(suffix);
  await page.locator('#inventory-count-search-form').getByRole('button', { name: '搜索', exact: true }).click();
  const firstInput = page.getByRole('textbox', { name: `${first!.name} 实盘数`, exact: true });
  const secondInput = page.getByRole('textbox', { name: `${second!.name} 实盘数`, exact: true });
  await expect(firstInput).toBeVisible();
  await expect(secondInput).toBeVisible();
  await firstInput.fill('10');
  await secondInput.fill('18');

  const summaryValue = (label: string) => page.getByText(label, { exact: true }).locator('xpath=following-sibling::div');
  await expect(summaryValue('盘亏合计')).toHaveText('10.00 个、2.00 箱');
  await expect(summaryValue('盘盈合计')).toHaveText('0');

  await firstInput.fill('30');
  await secondInput.fill('22');
  await expect(summaryValue('盘盈合计')).toHaveText('10.00 个、2.00 箱');
  await expect(summaryValue('盘亏合计')).toHaveText('0');

  await page.getByRole('button', { name: '核对并提交盘点过账（2 条）', exact: true }).click();
  const dialog = page.getByRole('alertdialog');
  await expect(dialog).toContainText('盘盈 10.00 个、2.00 箱');
  await expect(dialog).not.toContainText('12.00');
  await dialog.getByRole('textbox', { name: '盘点过账原因', exact: true }).fill('按单位核对盘点合计');
  await dialog.getByRole('button', { name: '确认过账', exact: true }).click();
  await expect(dialog).toBeHidden();

  await expect.poll(() => withSupplyChainDb(async (db) => (await db.query<{ id: string; stock: string }>(
    'SELECT id, "currentStock"::text AS stock FROM "Material" WHERE id = ANY($1::text[]) ORDER BY id', [[first!.id, second!.id]],
  )).rows.map((row) => row.stock))).toEqual(['30.00', '22.00']);
  expect(errors).toEqual([]);
});

test('车间用料的今日入库和出库按计量单位分别显示，不把个和箱相加', async ({ page }) => {
  const { suffix, warehouseId, locationId, materials } = await seedUnitMaterials();
  await withSupplyChainDb(async (db) => {
    const { rows: [operator] } = await db.query<{ id: string }>('SELECT id FROM "User" WHERE username=$1', [E2E_USERS.owner.username]);
    const movements: Array<[string, 'IN' | 'OUT', string]> = [
      [materials[0]!.id, 'IN', '1'], [materials[1]!.id, 'IN', '1'], [materials[2]!.id, 'IN', '2'],
      [materials[1]!.id, 'OUT', '0.5'],
    ];
    for (const [materialId, direction, quantity] of movements) {
      await db.query(
        `INSERT INTO "MaterialTransaction" (id,"materialId","warehouseId","locationId",direction,quantity,"reasonType","operatorId","occurredAt","createdAt")
         VALUES ($1,$2,$3,$4,$5::"TxDirection",$6,'ADJUSTMENT',$7,now() AT TIME ZONE 'UTC',now() AT TIME ZONE 'UTC')`,
        [`e2e-unit-tx-${randomUUID()}`, materialId, warehouseId, locationId, direction, quantity, operator!.id],
      );
    }
  });

  await login(page, { username: E2E_USERS.owner.username, password: E2E_PASSWORD, from: `/foreman/materials?q=${suffix}` });
  await expect(page.getByRole('heading', { name: '车间用料', exact: true })).toBeVisible();
  await expect(page.getByRole('row').filter({ hasText: materials[0]!.name })).toBeVisible();

  const card = (label: string) => page.getByText(label, { exact: true }).locator('xpath=..');
  await expect(card('今日入库')).toContainText('3.00 个、1.00 箱');
  await expect(card('今日出库')).toContainText('0.50 箱');
  await expect(card('今日入库')).not.toContainText('4.00');
});

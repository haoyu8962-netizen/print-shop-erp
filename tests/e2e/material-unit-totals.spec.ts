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

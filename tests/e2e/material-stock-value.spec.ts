import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { E2E_PASSWORD, E2E_USERS, login } from './_helpers';
import { assertSupplyChainIsolation, withSupplyChainDb } from './_supply-chain-fixtures';

test.beforeEach(assertSupplyChainIsolation);

/** 独立仓库中建立指定库存和参考成本的物料，用相同后缀搜索即可只看这些物料。 */
async function seedMaterials(stocks: readonly { stock: number; cost: string | null }[]) {
  const suffix = randomUUID().slice(0, 8);
  const warehouseId = `e2e-value-warehouse-${suffix}`;
  const locationId = `e2e-value-location-${suffix}`;
  const ids = stocks.map((_, index) => `e2e-value-${index}-${suffix}`);
  await withSupplyChainDb(async (db) => {
    await db.query('INSERT INTO "Warehouse" (id,code,name,"updatedAt") VALUES ($1,$2,$3,NOW())', [warehouseId, `E2E-VAL-${suffix}`, `金额仓${suffix}`]);
    await db.query('INSERT INTO "WarehouseLocation" (id,"warehouseId",code,name,"updatedAt") VALUES ($1,$2,\'A01\',\'一号架\',NOW())', [locationId, warehouseId]);
    for (const [index, { stock, cost }] of stocks.entries()) {
      await db.query('INSERT INTO "Material" (id,code,name,category,unit,"averageCost","updatedAt") VALUES ($1,$2,$3,\'OTHER\',\'个\',$4,NOW())', [ids[index], `E2E-VAL-${index}-${suffix}`, `金额物料${index}${suffix}`, cost]);
      await db.query('INSERT INTO "MaterialLocationStock" (id,"materialId","warehouseId","locationId","currentStock","updatedAt") VALUES ($1,$2,$3,$4,$5,NOW())', [`mls-${ids[index]}`, ids[index], warehouseId, locationId, stock]);
    }
  });
  return { suffix, ids };
}

test('库存金额区分全部缺成本、部分缺成本和全部已知，补录参考成本后重新计算', async ({ page }) => {
  const { suffix, ids } = await seedMaterials([{ stock: 10, cost: null }, { stock: 4, cost: null }]);
  const setCost = (index: number, cost: string) => withSupplyChainDb((db) => db.query('UPDATE "Material" SET "averageCost"=$2,"updatedAt"=NOW() WHERE id=$1', [ids[index], cost]));
  await login(page, { username: E2E_USERS.owner.username, password: E2E_PASSWORD, from: `/foreman/materials?q=${suffix}` });
  const card = page.locator('[data-slot="dashboard-kpi"]').filter({ hasText: '库存金额' });

  await expect(card).toContainText('2 种有库存的物料缺少参考成本，暂时无法计算');
  await expect(card).not.toContainText('¥');

  await setCost(0, '1.2500');
  await page.reload();
  await expect(card).toContainText('已知库存金额');
  await expect(card).toContainText('¥ 12.50');
  await expect(card).toContainText('1 种有库存的物料缺少参考成本，未计入');

  await setCost(1, '0.5000');
  await page.reload();
  await expect(card).toContainText('¥ 14.50');
  await expect(card).not.toContainText('缺少参考成本');
  await expect(card).not.toContainText('已知');
});

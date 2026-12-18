import { randomUUID } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import { E2E_PASSWORD, E2E_USERS, login } from './_helpers';
import { assertSupplyChainIsolation, withSupplyChainDb } from './_supply-chain-fixtures';

test.beforeEach(assertSupplyChainIsolation);

type CountedMaterial = { id: string; code: string; name: string };

/** 两种物料在同一独立仓库的同一库位各有 10 个。 */
async function seedCountedMaterials() {
  const suffix = randomUUID().slice(0, 8);
  const warehouseId = `e2e-count-warehouse-${suffix}`;
  const locationId = `e2e-count-location-${suffix}`;
  const materials = (['甲', '乙'] as const).map((label, index): CountedMaterial => ({
    id: `e2e-count-material-${index}-${suffix}`, code: `E2E-COUNT-${index}-${suffix}`, name: `盘点物料${label}${suffix}`,
  }));
  await withSupplyChainDb(async (db) => {
    await db.query('INSERT INTO "Warehouse" (id,code,name,"updatedAt") VALUES ($1,$2,$3,NOW())', [warehouseId, `E2E-COUNT-${suffix}`, `盘点仓${suffix}`]);
    await db.query('INSERT INTO "WarehouseLocation" (id,"warehouseId",code,name,"updatedAt") VALUES ($1,$2,\'A01\',\'一号架\',NOW())', [locationId, warehouseId]);
    for (const material of materials) {
      await db.query('INSERT INTO "Material" (id,code,name,category,unit,"updatedAt") VALUES ($1,$2,$3,\'OTHER\',\'个\',NOW())', [material.id, material.code, material.name]);
      await db.query('INSERT INTO "MaterialLocationStock" (id,"materialId","warehouseId","locationId","currentStock","updatedAt") VALUES ($1,$2,$3,$4,10,NOW())', [`mls-${material.id}`, material.id, warehouseId, locationId]);
    }
  });
  return { suffix, locationId, first: materials[0]!, second: materials[1]! };
}

async function searchMaterial(page: Page, query: string) {
  await page.getByRole('textbox', { name: '搜索盘点物料' }).fill(query);
  await page.locator('#inventory-count-search-form').getByRole('button', { name: '搜索', exact: true }).click();
}

const countInput = (page: Page, material: CountedMaterial) => page.getByRole('textbox', { name: `${material.name} 实盘数`, exact: true });

async function openCountPage(page: Page) {
  await login(page, { username: E2E_USERS.owner.username, password: E2E_PASSWORD, from: '/owner/materials/count' });
  await expect(page.getByRole('heading', { name: '库存盘点', exact: true })).toBeVisible();
}

async function postCount(page: Page, rows: number) {
  await page.getByRole('button', { name: `核对并提交盘点过账（${rows} 条）`, exact: true }).click();
  const dialog = page.getByRole('alertdialog');
  await dialog.getByRole('textbox', { name: '盘点过账原因', exact: true }).fill('分批盘点核对实物');
  await dialog.getByRole('button', { name: '确认过账', exact: true }).click();
}

const currentStock = (material: CountedMaterial) => withSupplyChainDb(async (db) => (await db.query<{ material: string; location: string }>(
  'SELECT m."currentStock"::text AS material, s."currentStock"::text AS location FROM "Material" m JOIN "MaterialLocationStock" s ON s."materialId"=m.id WHERE m.id=$1', [material.id],
)).rows[0]);

const setMaterialActive = (material: CountedMaterial, isActive: boolean) => withSupplyChainDb((db) => db.query(
  'UPDATE "Material" SET "isActive"=$2,"updatedAt"=NOW() WHERE id=$1', [material.id, isActive],
));

test('停用物料在盘点页标明且不能录入，填写期间被停用时指明物料，其余物料仍能过账', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const { suffix, first, second } = await seedCountedMaterials();
  await openCountPage(page);
  await searchMaterial(page, suffix);
  await countInput(page, first).fill('9');
  await countInput(page, second).fill('21');

  await setMaterialActive(first, false);
  await postCount(page, 2);
  const form = page.locator('#inventory-count-form');
  await expect(form).toContainText(`盘点物料已停用：${first.name}（${first.code}）`);
  expect(await currentStock(first)).toEqual({ material: '10.00', location: '10.00' });
  expect(await currentStock(second)).toEqual({ material: '10.00', location: '10.00' });

  // 失败后页面自动标明停用物料，其余已填写的行可以直接重新提交。
  await expect(countInput(page, first)).toBeDisabled();
  await expect(form.getByRole('row').filter({ hasText: first.code })).toContainText('已停用');
  await expect(countInput(page, second)).toHaveValue('21');
  await postCount(page, 1);
  await expect(form).toContainText('盘点已过账');
  expect(await currentStock(first)).toEqual({ material: '10.00', location: '10.00' });
  expect(await currentStock(second)).toEqual({ material: '21.00', location: '21.00' });

  // 重新启用后，之前填写的实盘数仍可提交。
  await setMaterialActive(first, true);
  await searchMaterial(page, suffix);
  await expect(countInput(page, first)).toBeEnabled();
  await expect(countInput(page, first)).toHaveValue('9');
  await postCount(page, 1);
  await expect.poll(() => currentStock(first)).toEqual({ material: '9.00', location: '9.00' });

  // 打开页面前就已停用的物料同样不能录入。
  await setMaterialActive(second, false);
  await page.reload();
  await searchMaterial(page, suffix);
  await expect(countInput(page, second)).toBeDisabled();
  await expect(countInput(page, first)).toBeEnabled();
  expect(errors).toEqual([]);
});

test('分批盘点时，先提交的一批不会清掉另一批已填写的实盘数', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const { first, second } = await seedCountedMaterials();
  await openCountPage(page);

  await searchMaterial(page, first.code);
  await countInput(page, first).fill('9');
  await searchMaterial(page, second.code);
  await countInput(page, second).fill('21');
  await expect(countInput(page, first)).toHaveCount(0);

  await postCount(page, 1);
  await expect(page.locator('#inventory-count-form')).toContainText('盘点已过账');
  expect(await currentStock(first)).toEqual({ material: '10.00', location: '10.00' });
  expect(await currentStock(second)).toEqual({ material: '21.00', location: '21.00' });
  await expect(countInput(page, second)).toHaveValue('');

  await searchMaterial(page, first.code);
  await expect(countInput(page, first)).toHaveValue('9');
  await postCount(page, 1);
  await expect.poll(() => currentStock(first)).toEqual({ material: '9.00', location: '9.00' });
  expect(await currentStock(second)).toEqual({ material: '21.00', location: '21.00' });
  expect(errors).toEqual([]);
});

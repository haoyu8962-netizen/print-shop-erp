import { randomUUID } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import { E2E_PASSWORD, E2E_USERS, login } from './_helpers';
import { assertSupplyChainIsolation, withSupplyChainDb } from './_supply-chain-fixtures';

test.beforeEach(assertSupplyChainIsolation);

/** 一种物料，只在一个库位有 30 张。 */
async function seedMaterial(category: 'PAPER' | 'OTHER') {
  const suffix = randomUUID().slice(0, 8);
  const id = `e2e-detail-${suffix}`;
  await withSupplyChainDb(async (db) => {
    await db.query('INSERT INTO "Warehouse" (id,code,name,"updatedAt") VALUES ($1,$2,$3,NOW())', [`w-${id}`, `E2E-DET-${suffix}`, `详情仓${suffix}`]);
    await db.query('INSERT INTO "WarehouseLocation" (id,"warehouseId",code,name,"updatedAt") VALUES ($1,$2,\'A01\',\'一号架\',NOW())', [`l-${id}`, `w-${id}`]);
    await db.query('INSERT INTO "Material" (id,code,name,category,unit,"updatedAt") VALUES ($1,$2,$3,$4::"MaterialCategory",\'张\',NOW())', [id, `E2E-DET-${suffix}`, `详情物料${suffix}`, category]);
    await db.query('INSERT INTO "MaterialLocationStock" (id,"materialId","warehouseId","locationId","currentStock","updatedAt") VALUES ($1,$2,$3,$4,30,NOW())', [`mls-${id}`, id, `w-${id}`, `l-${id}`]);
  });
  return { id, warehouseName: `详情仓${suffix}` };
}

async function shownStock(page: Page, warehouseName: string) {
  const total = await page.getByText(/当前库存 [\d.]+ 张/).first().innerText();
  const location = await page.getByRole('row').filter({ hasText: warehouseName }).innerText();
  return { total: total.match(/当前库存 ([\d.]+) 张/)?.[1], location: location.match(/([\d.]+) 张/)?.[1] };
}

for (const { name, base, category } of [
  { name: '车间用料详情', base: '/foreman/materials', category: 'OTHER' },
  { name: '物料详情', base: '/owner/materials', category: 'OTHER' },
  { name: '纸张详情', base: '/owner/rules/papers', category: 'PAPER' },
] as const) {
  test(`${name}加载过程中有入库过账时，总库存仍等于库位合计`, async ({ page }) => {
    test.setTimeout(120_000);
    const material = await seedMaterial(category);
    const href = `${base}/${material.id}`;
    await login(page, { username: E2E_USERS.owner.username, password: E2E_PASSWORD, from: href });
    await expect.poll(() => shownStock(page, material.warehouseName)).toEqual({ total: '30', location: '30' });

    // 入库事务先占住库位库存表：页面读完总库存后停在库位查询上，入库提交后才继续。
    await withSupplyChainDb(async (db) => {
      await db.query('BEGIN');
      await db.query('LOCK TABLE "MaterialLocationStock" IN ACCESS EXCLUSIVE MODE');
      const { rows: [{ pid }] } = await db.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
      const reload = page.reload();
      try {
        await withSupplyChainDb((observer) => expect.poll(async () => (await observer.query<{ count: number }>(
          'SELECT count(*)::int AS count FROM pg_stat_activity WHERE $1::int = ANY(pg_blocking_pids(pid))', [pid],
        )).rows[0]!.count, { timeout: 30_000 }).toBeGreaterThan(0));
        await db.query('UPDATE "MaterialLocationStock" SET "currentStock"="currentStock"+1,"updatedAt"=NOW() WHERE "materialId"=$1', [material.id]);
      } finally {
        await db.query('COMMIT');
        await reload;
      }
    });
    await expect(page.getByRole('row').filter({ hasText: material.warehouseName })).toBeVisible();
    const during = await shownStock(page, material.warehouseName);
    expect(during.location).toBe(during.total);

    await page.reload();
    await expect.poll(() => shownStock(page, material.warehouseName)).toEqual({ total: '31', location: '31' });
  });
}

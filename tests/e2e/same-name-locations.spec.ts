import { randomUUID } from 'node:crypto';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { E2E_PASSWORD, E2E_USERS, login } from './_helpers';
import { assertSupplyChainIsolation, withSupplyChainDb } from './_supply-chain-fixtures';

test.beforeEach(assertSupplyChainIsolation);

/** 一个仓库内有两个同名库位，物料在 B 库位有 10 个。 */
async function seedSameNameLocations() {
  const suffix = randomUUID().slice(0, 8);
  const fixture = {
    materialId: `e2e-same-material-${suffix}`, materialCode: `E2E-SAME-${suffix}`,
    warehouseId: `e2e-same-warehouse-${suffix}`, warehouseCode: `E2E-WH-${suffix}`, warehouseName: `同名仓${suffix}`,
    firstId: `e2e-same-a-${suffix}`, secondId: `e2e-same-b-${suffix}`, orderId: `e2e-same-order-${suffix}`,
  };
  await withSupplyChainDb(async (db) => {
    await db.query('INSERT INTO "Warehouse" (id,code,name,"updatedAt") VALUES ($1,$2,$3,NOW())', [fixture.warehouseId, fixture.warehouseCode, fixture.warehouseName]);
    for (const [id, code] of [[fixture.firstId, 'SHELF-A'], [fixture.secondId, 'SHELF-B']]) {
      await db.query('INSERT INTO "WarehouseLocation" (id,"warehouseId",code,name,"updatedAt") VALUES ($1,$2,$3,\'同名货架\',NOW())', [id, fixture.warehouseId, code]);
    }
    await db.query('INSERT INTO "Material" (id,code,name,category,unit,"updatedAt") VALUES ($1,$2,$3,\'OTHER\',\'个\',NOW())', [fixture.materialId, fixture.materialCode, `同名库位物料${suffix}`]);
    await db.query('INSERT INTO "MaterialLocationStock" (id,"materialId","warehouseId","locationId","currentStock","updatedAt") VALUES ($1,$2,$3,$4,10,NOW())', [`mls-${suffix}`, fixture.materialId, fixture.warehouseId, fixture.secondId]);
    await db.query('INSERT INTO "PurchaseOrder" (id,"purchaseNo","supplierCode","supplierName","updatedAt") VALUES ($1,$2,$3,\'同名库位供应商\',NOW())', [fixture.orderId, `E2E-SAME-${suffix}`, `E2E-SUP-${suffix}`]);
    await db.query('INSERT INTO "PurchaseOrderItem" (id,"purchaseOrderId","materialId",quantity,"updatedAt") VALUES ($1,$2,$3,15,NOW())', [`${fixture.orderId}-item`, fixture.orderId, fixture.materialId]);
  });
  const label = (code: string) => `${fixture.warehouseCode} · ${fixture.warehouseName} / ${code} · 同名货架`;
  return { ...fixture, firstLabel: label('SHELF-A'), secondLabel: label('SHELF-B') };
}

type Fixture = Awaited<ReturnType<typeof seedSameNameLocations>>;

const stockByLocation = (fixture: Fixture) => withSupplyChainDb(async (db) => Object.fromEntries((await db.query<{ code: string; stock: string }>(
  'SELECT l.code, s."currentStock"::text AS stock FROM "MaterialLocationStock" s JOIN "WarehouseLocation" l ON l.id=s."locationId" WHERE s."materialId"=$1', [fixture.materialId],
)).rows.map((row) => [row.code, row.stock])));

const openAsAdmin = (page: Page, from: string) => login(page, { username: E2E_USERS.owner.username, password: E2E_PASSWORD, from });

async function expectDistinctOptions(select: Locator, fixture: Fixture) {
  await expect(select.locator('option').filter({ hasText: fixture.warehouseName })).toHaveText([fixture.firstLabel, fixture.secondLabel]);
}

test('采购收货时，同名库位按编码区分，核对后只计入所选库位', async ({ page }) => {
  const fixture = await seedSameNameLocations();
  await openAsAdmin(page, `/owner/purchases/${fixture.orderId}`);
  const location = page.getByLabel('收货库位', { exact: true });
  await expectDistinctOptions(location, fixture);

  await location.selectOption({ label: fixture.firstLabel });
  await page.getByLabel('本次收货数量（个）', { exact: true }).fill('5');
  await page.getByRole('button', { name: '核对并确认收货过账', exact: true }).click();
  const dialog = page.getByRole('alertdialog');
  await expect(dialog).toContainText(`库位：${fixture.firstLabel}`);
  await dialog.getByRole('button', { name: '收货过账', exact: true }).click();
  await expect(page.getByText('✓ 采购收货已过账', { exact: true })).toBeVisible();
  expect(await stockByLocation(fixture)).toEqual({ 'SHELF-A': '5.00', 'SHELF-B': '10.00' });
});

test('分库位收货后，取消过账前能核对原库位、单价和备注，原库位不足时指明库位', async ({ page }) => {
  test.setTimeout(120_000);
  const fixture = await seedSameNameLocations();
  await openAsAdmin(page, `/owner/purchases/${fixture.orderId}`);
  const batches = [
    { label: fixture.firstLabel, unitCost: '1.25', remark: '甲批外箱完好' },
    { label: fixture.secondLabel, unitCost: '1.5', remark: '乙批外箱受潮' },
  ] as const;
  for (const batch of batches) {
    await page.getByLabel('收货库位', { exact: true }).selectOption({ label: batch.label });
    await page.getByLabel('本次收货数量（个）', { exact: true }).fill('5');
    await page.getByLabel('单位成本（选填）', { exact: true }).fill(batch.unitCost);
    await page.getByLabel('备注（选填）', { exact: true }).fill(batch.remark);
    await page.getByRole('button', { name: '核对并确认收货过账', exact: true }).click();
    await page.getByRole('alertdialog').getByRole('button', { name: '收货过账', exact: true }).click();
    await expect(page.getByText(batch.remark, { exact: true })).toBeVisible();
  }
  const receiptCard = (remark: string) => page.locator('div')
    .filter({ hasText: remark, has: page.getByRole('button', { name: '取消收货过账', exact: true }) }).last();

  for (const batch of batches) {
    const card = receiptCard(batch.remark);
    await expect(card).toContainText(`库位：${batch.label}`);
    await expect(card).toContainText(`单位成本：${batch.unitCost}`);
    await card.getByRole('button', { name: '取消收货过账', exact: true }).click();
    const dialog = page.getByRole('alertdialog');
    await expect(dialog).toContainText(`从 ${batch.label} 扣回`);
    await expect(dialog).toContainText(`单位成本：${batch.unitCost}`);
    await expect(dialog).toContainText(`收货备注：${batch.remark}`);
    await dialog.getByRole('button', { name: '保留过账', exact: true }).click();
    await expect(dialog).toBeHidden();
  }

  // 把甲批货物调走：总库存仍然充足，但原库位已没有货。
  await page.goto('/owner/warehouses');
  const transfer = page.locator('#stock-transfer-form');
  await transfer.getByLabel('物料', { exact: true }).selectOption(fixture.materialId);
  await transfer.getByLabel('来源库位', { exact: true }).selectOption({ label: fixture.firstLabel });
  await transfer.getByLabel('目标库位', { exact: true }).selectOption({ label: fixture.secondLabel });
  await transfer.getByLabel('调拨数量（个）', { exact: true }).fill('4');
  await transfer.getByRole('button', { name: '确认调拨', exact: true }).click();
  await expect(transfer).toContainText(/调拨单 .+ 已完成/);
  expect(await stockByLocation(fixture)).toEqual({ 'SHELF-A': '1.00', 'SHELF-B': '19.00' });

  await page.goto(`/owner/purchases/${fixture.orderId}`);
  const cancel = async (remark: string) => {
    await receiptCard(remark).getByRole('button', { name: '取消收货过账', exact: true }).click();
    const dialog = page.getByRole('alertdialog');
    await dialog.getByRole('textbox', { name: /^取消理由/u }).fill('供应商送错，已退回');
    await dialog.getByRole('button', { name: '取消并反向出库', exact: true }).click();
  };
  await cancel('甲批外箱完好');
  const failure = receiptCard('甲批外箱完好').getByRole('alert');
  await expect(failure).toContainText(`原收货库位 ${fixture.firstLabel} 现有 1.00 个，不足以扣回 5.00 个`);
  await expect(failure).toContainText('调回原库位后再取消');
  expect(await stockByLocation(fixture)).toEqual({ 'SHELF-A': '1.00', 'SHELF-B': '19.00' });

  await cancel('乙批外箱受潮');
  await expect(page.getByText('取消原因：供应商送错，已退回', { exact: true })).toBeVisible();
  expect(await stockByLocation(fixture)).toEqual({ 'SHELF-A': '1.00', 'SHELF-B': '14.00' });
  // 已取消的收货记录仍可核对当时的库位。
  await expect(page.getByText(`库位：${fixture.secondLabel}`)).toBeVisible();
});

test('手工出入库时，同名库位按编码区分，库位库存也显示编码', async ({ page }) => {
  const fixture = await seedSameNameLocations();
  await openAsAdmin(page, `/owner/materials/${fixture.materialId}`);
  const form = page.locator('#stock-transaction-form');
  const location = form.getByLabel('库位', { exact: true });
  await expectDistinctOptions(location, fixture);

  await form.getByLabel('方向', { exact: true }).selectOption('OUT');
  await location.selectOption({ label: fixture.secondLabel });
  await form.getByLabel('数量（个）', { exact: true }).fill('4');
  await form.getByRole('button', { name: '核对并提交出入库', exact: true }).click();
  const dialog = page.getByRole('alertdialog');
  await expect(dialog).toContainText(`库位：${fixture.secondLabel}`);
  await dialog.getByRole('button', { name: '确认提交出入库', exact: true }).click();
  await expect(form).toContainText('库存已更新');
  expect(await stockByLocation(fixture)).toEqual({ 'SHELF-B': '6.00' });

  for (const path of ['/owner/materials', '/foreman/materials']) {
    await page.goto(`${path}/${fixture.materialId}`);
    const stockRow = page.getByRole('region', { name: '物料库位库存' }).getByRole('row').filter({ hasText: '同名货架' });
    await expect(stockRow.getByRole('cell')).toHaveText([`${fixture.warehouseName}${fixture.warehouseCode}`, '同名货架SHELF-B', '6 个']);
  }
});

test('调拨时，两端的同名库位按编码区分，调拨记录也显示编码', async ({ page }) => {
  const fixture = await seedSameNameLocations();
  await openAsAdmin(page, '/owner/warehouses');
  const form = page.locator('#stock-transfer-form');
  const source = form.getByLabel('来源库位', { exact: true });
  const destination = form.getByLabel('目标库位', { exact: true });
  await expectDistinctOptions(source, fixture);
  await expectDistinctOptions(destination, fixture);

  await form.getByLabel('物料', { exact: true }).selectOption(fixture.materialId);
  await source.selectOption({ label: fixture.secondLabel });
  await destination.selectOption({ label: fixture.firstLabel });
  await form.getByLabel('调拨数量（个）', { exact: true }).fill('3');
  await form.getByRole('button', { name: '确认调拨', exact: true }).click();
  await expect(form).toContainText(/调拨单 .+ 已完成/);
  expect(await stockByLocation(fixture)).toEqual({ 'SHELF-A': '3.00', 'SHELF-B': '7.00' });
  await expect(page.getByText(`${fixture.secondLabel} → ${fixture.firstLabel}`)).toBeVisible();
});

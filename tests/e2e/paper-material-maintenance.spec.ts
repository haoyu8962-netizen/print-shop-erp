import { randomUUID } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import { E2E_PASSWORD, E2E_USERS, getUserIdByUsername, login, withDb } from './_helpers';

const suffix = () => randomUUID().slice(0, 8);

async function loginAsAdmin(page: Page, from: string) {
  await login(page, { username: E2E_USERS.owner.username, password: E2E_PASSWORD, from });
}

/** 一种 160g 纸张、它的中号封用料清单，以及使用这种纸张的 2000 件空白封草稿工单。 */
async function seedPaperWithBlankBom() {
  const id = suffix();
  const fixture = { paperId: `e2e-paper-${id}`, paperType: `用料纸${id}`, paperName: `160g用料纸${id}`, bomName: `用料清单${id}`, orderId: `e2e-paper-order-${id}` };
  const salesId = await getUserIdByUsername(E2E_USERS.sales.username);
  await withDb(async (db) => {
    await db.query(`INSERT INTO "Material" (id,code,name,category,specification,unit,"updatedAt") VALUES ($1,$2,$3,'PAPER','160g','张',NOW())`,
      [fixture.paperId, `E2E-PAPER-${id}`, fixture.paperName]);
    await db.query(`INSERT INTO "BillOfMaterial" (id,name,"baseQuantity","blankPaperMaterialId","blankSpecificationKey","updatedAt") VALUES ($1,$2,1000,$3,'mid',NOW())`,
      [`e2e-bom-${id}`, fixture.bomName, fixture.paperId]);
    await db.query(`INSERT INTO "BillOfMaterialItem" (id,"bomId","materialId",quantity,"updatedAt") VALUES ($1,$2,$3,500,NOW())`,
      [`e2e-bom-item-${id}`, `e2e-bom-${id}`, fixture.paperId]);
    await db.query(`INSERT INTO "Order" (id,"orderNo","customName","settlementType","submitterId","submitterRole","createdById","updatedAt")
      VALUES ($1,$2,$3,'EXTERNAL_SALES',$4,'SALES',$4,NOW())`, [fixture.orderId, `E2E-PAPER-${id}`, `用料核对${id}`, salesId]);
    await db.query(`INSERT INTO "OrderItem" (id,"orderId",sequence,name,quantity,"foilTechnique","pricingRoute","productStructure","paperType","paperWeightGsm",specification,"updatedAt")
      VALUES ($1,$2,1,'中号封',2000,'NONE','STOCK_BLANK','STANDARD_ENVELOPE',$3,160,'中号封80×115',NOW())`, [`e2e-paper-item-${id}`, fixture.orderId, fixture.paperType]);
  });
  return fixture;
}

async function saveSpecification(page: Page, paperId: string, specification: string) {
  await page.goto(`/foreman/materials/${paperId}`);
  await page.getByLabel('规格（选填）', { exact: true }).fill(specification);
  await page.getByRole('button', { name: '保存修改', exact: true }).click();
}

const savedSpecification = (paperId: string) => withDb(async (db) =>
  (await db.query<{ specification: string | null }>('SELECT specification FROM "Material" WHERE id=$1', [paperId])).rows[0]!.specification);

async function seedPaper(name: string, specification: string, isActive = true) {
  const id = suffix();
  const paperId = `e2e-paper-${id}`;
  await withDb((db) => db.query(`INSERT INTO "Material" (id,code,name,category,specification,unit,"isActive","updatedAt") VALUES ($1,$2,$3,'PAPER',$4,'张',$5,NOW())`,
    [paperId, `E2E-PAPER-${id}`, name, specification, isActive]));
  return paperId;
}

async function createPaper(page: Page, name: string, specification: string) {
  await page.goto('/foreman/materials/new');
  await page.getByLabel('物料名称', { exact: true }).fill(name);
  await page.getByLabel('分类', { exact: true }).selectOption('PAPER');
  await page.getByLabel('规格（选填）', { exact: true }).fill(specification);
  await page.getByRole('button', { name: '创建物料', exact: true }).click();
}

const papersNamed = (name: string) => withDb(async (db) => (await db.query<{ specification: string | null; isActive: boolean; safetyStock: string | null }>(
  'SELECT specification,"isActive","safetyStock"::text FROM "Material" WHERE name=$1 ORDER BY specification', [name],
)).rows);

/** 两种纸张各有中号封用料清单，都含一种共用辅料和一种专用辅料；工单两款各用一种纸张。 */
async function seedTwoBlankItemsSharingMaterial() {
  const id = suffix();
  const salesId = await getUserIdByUsername(E2E_USERS.sales.username);
  const fixture = { orderId: `e2e-usage-order-${id}`, sharedName: `共用辅料${id}`, exclusiveIds: [] as string[], exclusiveNames: [] as string[] };
  await withDb(async (db) => {
    const material = (materialId: string, name: string, category: string, specification: string | null) => db.query(
      `INSERT INTO "Material" (id,code,name,category,specification,unit,"updatedAt") VALUES ($1,$2,$3,$4::"MaterialCategory",$5,'张',NOW())`,
      [materialId, `E2E-${materialId}`, name, category, specification]);
    await material(`e2e-shared-${id}`, fixture.sharedName, 'OTHER', null);
    await db.query(`INSERT INTO "Order" (id,"orderNo","customName","settlementType","submitterId","submitterRole","createdById","updatedAt")
      VALUES ($1,$2,$3,'EXTERNAL_SALES',$4,'SALES',$4,NOW())`, [fixture.orderId, `E2E-USAGE-${id}`, `用料汇总${id}`, salesId]);
    for (const sequence of [1, 2]) {
      const key = `${id}-${sequence}`;
      const paperType = `汇总纸${key}`;
      const exclusiveId = `e2e-exclusive-${key}`;
      fixture.exclusiveIds.push(exclusiveId);
      fixture.exclusiveNames.push(`专用辅料${key}`);
      await material(`e2e-paper-${key}`, `160g${paperType}`, 'PAPER', '160g');
      await material(exclusiveId, `专用辅料${key}`, 'OTHER', null);
      await db.query(`INSERT INTO "BillOfMaterial" (id,name,"baseQuantity","blankPaperMaterialId","blankSpecificationKey","updatedAt") VALUES ($1,$2,1000,$3,'mid',NOW())`,
        [`e2e-bom-${key}`, `汇总用料${key}`, `e2e-paper-${key}`]);
      await db.query(`INSERT INTO "BillOfMaterialItem" (id,"bomId","materialId",quantity,"updatedAt") VALUES ($1,$2,$3,500,NOW()),($4,$2,$5,10,NOW())`,
        [`e2e-bom-shared-${key}`, `e2e-bom-${key}`, `e2e-shared-${id}`, `e2e-bom-exclusive-${key}`, exclusiveId]);
      await db.query(`INSERT INTO "OrderItem" (id,"orderId",sequence,name,quantity,"foilTechnique","pricingRoute","productStructure","paperType","paperWeightGsm",specification,"updatedAt")
        VALUES ($1,$2,$3,$4,2000,'NONE','STOCK_BLANK','STANDARD_ENVELOPE',$5,160,'中号封80×115',NOW())`,
        [`e2e-usage-item-${key}`, fixture.orderId, sequence, `中号封${sequence}`, paperType]);
    }
  });
  return fixture;
}

test('有款式的用料清单含停用物料时，用料汇总注明只含已估算款式和未估算原因', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const fixture = await seedTwoBlankItemsSharingMaterial();
  const summary = page.getByRole('heading', { level: 3, name: /汇总$/ });
  const summaryBox = summary.locator('xpath=..');
  const sharedTotal = (quantity: string) => new RegExp(`${fixture.sharedName}\\s*${quantity} 张`);

  await loginAsAdmin(page, `/orders/${fixture.orderId}`);
  await expect(summary).toHaveText('汇总');
  await expect(summaryBox).toContainText(sharedTotal('2,000'));
  await expect(page.getByText(/未计入汇总/)).toHaveCount(0);

  await withDb((db) => db.query('UPDATE "Material" SET "isActive"=false WHERE id=$1', [fixture.exclusiveIds[1]]));
  expect(await withDb(async (db) => (await db.query<{ isActive: boolean }>('SELECT "isActive" FROM "Material" WHERE id=$1', [fixture.exclusiveIds[1]])).rows[0]!.isActive)).toBe(false);
  await page.reload();
  await expect(summary).toHaveText('已估算款式汇总');
  await expect(summaryBox).toContainText(sharedTotal('1,000'));
  const notice = summaryBox.getByRole('status').filter({ hasText: '另有 1 款未估算，未计入汇总' });
  await expect(notice).toBeVisible();
  await expect(notice).toContainText(`#2 用料清单包含已停用的物料“${fixture.exclusiveNames[1]}”`);

  // 手机宽度下说明完整换行，不撑出横向滚动。
  await page.setViewportSize({ width: 375, height: 667 });
  await expect(notice).toBeVisible();
  expect(await notice.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  expect(errors).toEqual([]);
});

test('车间用料不能新建或改成 120g 纸张，已有的 120g 纸张仍可维护其他资料', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const id = suffix();
  const current = await seedPaper(`160g车间纸${id}`, '160g');
  const historical = await seedPaper(`120g历史纸${id}`, '120g');
  await loginAsAdmin(page, '/foreman/materials/new');

  await createPaper(page, `120g新纸${id}`, '120g');
  await expect(page.getByText('120g 纸张已停用，请选择其他克重')).toBeVisible();
  await expect(page.getByLabel('物料名称', { exact: true })).toHaveValue(`120g新纸${id}`);
  expect(await papersNamed(`120g新纸${id}`)).toEqual([]);

  await page.goto(`/foreman/materials/${current}`);
  await page.getByLabel('物料名称', { exact: true }).fill(`120g车间纸${id}`);
  await page.getByLabel('规格（选填）', { exact: true }).fill('120g');
  await page.getByRole('button', { name: '保存修改', exact: true }).click();
  await expect(page.getByText('120g 纸张已停用，请选择其他克重')).toBeVisible();
  expect(await papersNamed(`160g车间纸${id}`)).toEqual([{ specification: '160g', isActive: true, safetyStock: null }]);

  await page.goto(`/foreman/materials/${historical}`);
  await page.getByLabel('安全库存（选填）', { exact: true }).fill('20');
  await page.getByRole('button', { name: '保存修改', exact: true }).click();
  await expect.poll(() => papersNamed(`120g历史纸${id}`)).toEqual([{ specification: '120g', isActive: true, safetyStock: '20.00' }]);
  expect(errors).toEqual([]);
});

test('新建、改名或启用与启用纸张重名时，在表单中提示原因并保留填写内容', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const id = suffix();
  const name = `车间纸a${id}`;
  const otherName = `另一种纸${id}`;
  const other = await seedPaper(otherName, '200g');
  const disabled = await seedPaper(` ${name.toUpperCase()}`, '230g', false);
  await loginAsAdmin(page, '/foreman/materials/new');

  await createPaper(page, name, '160g');
  await expect(page.getByRole('heading', { name: `编辑物料：${name}`, exact: true })).toBeVisible();
  const { code } = await withDb(async (db) => (await db.query<{ code: string }>('SELECT code FROM "Material" WHERE name=$1', [name])).rows[0]!);
  const message = `已存在同名的启用纸张（编码 ${code}，规格 160g）`;

  await createPaper(page, name, '180g');
  const nameInput = page.getByLabel('物料名称', { exact: true });
  await expect(nameInput).toHaveAttribute('aria-invalid', 'true');
  await expect(page.locator('#name-message')).toContainText(message);
  await expect(nameInput).toHaveValue(name);
  await expect(page.getByLabel('规格（选填）', { exact: true })).toHaveValue('180g');
  expect(await papersNamed(name)).toEqual([{ specification: '160g', isActive: true, safetyStock: null }]);

  await page.goto(`/foreman/materials/${other}`);
  await nameInput.fill(name.toUpperCase());
  await page.getByRole('button', { name: '保存修改', exact: true }).click();
  await expect(page.locator('#name-message')).toContainText(message);
  expect(await papersNamed(otherName)).toHaveLength(1);

  await page.goto(`/foreman/materials/${disabled}`);
  await page.getByRole('button', { name: '启用物料', exact: true }).click();
  await page.getByRole('alertdialog').getByRole('button', { name: '启用物料', exact: true }).click();
  await expect(page.getByText(message)).toBeVisible();
  expect(await papersNamed(` ${name.toUpperCase()}`)).toEqual([{ specification: '230g', isActive: false, safetyStock: null }]);
  expect(errors).toEqual([]);
});

test('同页启用或停用物料后，基本资料里未保存的成本仍保留，保存成功的提示不消失', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const id = suffix();
  const paperId = await seedPaper(`启停纸${id}`, '160g', false);
  await loginAsAdmin(page, `/foreman/materials/${paperId}`);
  const cost = page.getByLabel('参考平均成本（手工维护，选填）', { exact: true });
  await cost.fill('21.3350');
  await page.getByRole('button', { name: '启用物料', exact: true }).click();
  await page.getByRole('alertdialog').getByRole('button', { name: '启用物料', exact: true }).click();
  await expect(page.getByRole('alertdialog')).toHaveCount(0);
  await expect(page.getByRole('heading', { name: '停用物料', exact: true })).toBeVisible();
  await expect(cost).toHaveValue('21.3350');

  await page.getByRole('button', { name: '保存修改', exact: true }).click();
  await expect(page.getByText('物料已保存', { exact: true })).toBeVisible();
  await expect.poll(() => withDb(async (db) => (await db.query<{ averageCost: string | null }>(
    'SELECT "averageCost"::text FROM "Material" WHERE id=$1', [paperId])).rows[0]!.averageCost)).toBe('21.3350');
  await expect(page.getByText('物料已保存', { exact: true })).toBeVisible();
  expect(errors).toEqual([]);
});

for (const entry of [
  { label: '车间用料', base: '/foreman/materials' },
  { label: '规则中心纸张', base: '/owner/rules/papers' },
]) {
  test(`${entry.label}编辑页填写名称和规格后，启停或出入库不影响随后保存的内容`, async ({ page }) => {
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    const id = suffix();
    const paperId = await seedPaper(`原名纸${id}`, '160g', false);
    const readPaper = () => withDb(async (db) => (await db.query<{ name: string; specification: string; currentStock: string }>(
      'SELECT name,specification,"currentStock"::text FROM "Material" WHERE id=$1', [paperId])).rows[0]);
    const name = page.getByLabel('物料名称', { exact: true });
    const specification = page.getByLabel('规格（选填）', { exact: true });
    await loginAsAdmin(page, `${entry.base}/${paperId}`);

    await name.fill(`启用后名${id}`);
    await specification.fill('180g');
    await page.getByRole('button', { name: '启用物料', exact: true }).click();
    await page.getByRole('alertdialog').getByRole('button', { name: '启用物料', exact: true }).click();
    await expect(page.getByRole('alertdialog')).toHaveCount(0);
    await expect(page.getByRole('heading', { name: '停用物料', exact: true })).toBeVisible();
    await expect(name).toHaveValue(`启用后名${id}`);
    await page.getByRole('button', { name: '保存修改', exact: true }).click();
    await expect(page.getByText('物料已保存', { exact: true })).toBeVisible();
    expect(await readPaper()).toEqual({ name: `启用后名${id}`, specification: '180g', currentStock: '0.00' });

    await name.fill(`入库后名${id}`);
    await specification.fill('200g');
    await page.getByLabel('数量（张）', { exact: true }).fill('10');
    await page.getByRole('button', { name: '核对并提交出入库', exact: true }).click();
    await page.getByRole('alertdialog').getByRole('button', { name: '确认提交出入库', exact: true }).click();
    await expect(page.getByText(/当前库存 10(?:\.00)? 张/)).toBeVisible();
    await expect(name).toHaveValue(`入库后名${id}`);
    await page.getByRole('button', { name: '保存修改', exact: true }).click();
    await expect.poll(readPaper).toEqual({ name: `入库后名${id}`, specification: '200g', currentStock: '10.00' });
    expect(errors).toEqual([]);
  });
}

test('空白封用料纸张补填尺寸后，工单用料估算保持不变，也可以改回', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const fixture = await seedPaperWithBlankBom();
  const expectEstimate = async () => {
    await page.goto(`/orders/${fixture.orderId}`);
    const usage = page.getByRole('region', { name: '工单物料用量估算', exact: true });
    await expect(usage).toContainText('纸张规格物料清单');
    await expect(usage).toContainText(fixture.bomName);
    await expect(usage).toContainText('1,000');
  };
  await loginAsAdmin(page, `/orders/${fixture.orderId}`);
  await expectEstimate();

  for (const specification of ['160g A4', '787×1092mm 160g', 'A4 160g']) {
    await saveSpecification(page, fixture.paperId, specification);
    await expect.poll(() => savedSpecification(fixture.paperId)).toBe(specification);
    await expectEstimate();
  }

  await saveSpecification(page, fixture.paperId, '160g 红色');
  await expect(page.getByText(/规格只能填写克重和尺寸/)).toBeVisible();
  await expect(page.getByLabel('规格（选填）', { exact: true })).toHaveValue('160g 红色');
  expect(await savedSpecification(fixture.paperId)).toBe('A4 160g');

  await saveSpecification(page, fixture.paperId, '160g');
  await expect.poll(() => savedSpecification(fixture.paperId)).toBe('160g');
  await expectEstimate();
  expect(errors).toEqual([]);
});

test('改了名称和规格后因安全库存填错被退回，只修正库存再保存，名称和规格仍按页面所见保存', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const id = suffix();
  const paperId = await seedPaper(`退回前原名${id}`, '160g');
  await loginAsAdmin(page, `/foreman/materials/${paperId}`);
  const name = page.getByLabel('物料名称', { exact: true });
  const specification = page.getByLabel('规格（选填）', { exact: true });
  const safetyStock = page.getByLabel('安全库存（选填）', { exact: true });
  const save = page.getByRole('button', { name: '保存修改', exact: true });
  const readPaper = () => withDb(async (db) => (await db.query<{ name: string; specification: string; safetyStock: string | null }>(
    'SELECT name,specification,"safetyStock"::text FROM "Material" WHERE id=$1', [paperId])).rows[0]);

  await name.fill(`退回后新名${id}`);
  await specification.fill('200g');
  await safetyStock.fill('abc');
  await save.click();
  await expect(page.getByRole('link', { name: /安全库存：数量格式错误/ })).toBeVisible();
  await expect(name).toHaveValue(`退回后新名${id}`);
  await expect(specification).toHaveValue('200g');

  await safetyStock.fill('9');
  await save.click();
  await expect(page.getByText('物料已保存', { exact: true })).toBeVisible();
  expect(await readPaper()).toEqual({ name: `退回后新名${id}`, specification: '200g', safetyStock: '9.00' });
  expect(errors).toEqual([]);
});

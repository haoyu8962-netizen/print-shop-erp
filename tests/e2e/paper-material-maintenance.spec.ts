import { randomUUID } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import { E2E_PASSWORD, E2E_USERS, login, withDb } from './_helpers';

const papers = '/owner/rules/papers';
const suffix = () => randomUUID().slice(0, 8);

async function loginAsAdmin(page: Page, from: string) {
  await login(page, { username: E2E_USERS.owner.username, password: E2E_PASSWORD, from });
}

async function seedPaper(name: string, specification: string, isActive = true) {
  const id = suffix();
  const paperId = `e2e-paper-${id}`;
  await withDb((db) => db.query(`INSERT INTO "Material" (id,code,name,category,specification,unit,"isActive","updatedAt") VALUES ($1,$2,$3,'PAPER',$4,'张',$5,NOW())`,
    [paperId, `E2E-PAPER-${id}`, name, specification, isActive]));
  return paperId;
}

async function createPaper(page: Page, name: string, weight: string) {
  await page.goto(`${papers}/new`);
  await page.getByLabel('纸张名称', { exact: true }).fill(name);
  await page.getByLabel('克重（g）', { exact: true }).fill(weight);
  await page.getByRole('button', { name: '复核新纸张', exact: true }).click();
  await page.getByRole('button', { name: '创建纸张', exact: true }).click();
}

async function confirmPaperAction(page: Page, action: string) {
  await page.getByRole('button', { name: action, exact: true }).click();
  await page.getByRole('alertdialog').getByRole('button', { name: action, exact: true }).click();
  await expect(page.getByRole('alertdialog')).toHaveCount(0);
}

const papersNamed = (name: string) => withDb(async (db) => (await db.query<{ specification: string | null; isActive: boolean; outOfStock: boolean }>(
  'SELECT specification,"isActive","outOfStock" FROM "Material" WHERE name=$1 ORDER BY specification', [name],
)).rows);

const papersEndingWith = (name: string) => withDb(async (db) => (await db.query<{ name: string }>(
  `SELECT name FROM "Material" WHERE category='PAPER' AND name LIKE '%' || $1 ORDER BY name`, [name],
)).rows.map((row) => row.name));

test('纸张不能新建或改成 120g，已有的 120g 纸张仍可保存资料并标记缺货', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const id = suffix();
  const current = await seedPaper(`160g车间纸${id}`, '160g');
  const historical = await seedPaper(`120g历史纸${id}`, '120g');
  await loginAsAdmin(page, `${papers}/new`);

  await createPaper(page, `新纸${id}`, '120');
  await expect(page.getByText('120g 纸张已停用，请选择其他克重')).toBeVisible();
  await expect(page.getByLabel('纸张名称', { exact: true })).toHaveValue(`新纸${id}`);
  expect(await papersEndingWith(`新纸${id}`)).toEqual([]);

  await page.goto(`${papers}/${current}`);
  await page.getByLabel('物料名称', { exact: true }).fill(`120g车间纸${id}`);
  await page.getByLabel('规格（选填）', { exact: true }).fill('120g');
  await page.getByRole('button', { name: '保存修改', exact: true }).click();
  await expect(page.getByText('120g 纸张已停用，请选择其他克重')).toBeVisible();
  expect(await papersNamed(`160g车间纸${id}`)).toEqual([{ specification: '160g', isActive: true, outOfStock: false }]);

  await page.goto(`${papers}/${historical}`);
  await page.getByRole('button', { name: '保存修改', exact: true }).click();
  await expect(page.getByText('物料已保存', { exact: true })).toBeVisible();
  await confirmPaperAction(page, '标记缺货');
  await expect(page.getByText('纸张已标记为缺货', { exact: true })).toBeVisible();
  await expect.poll(() => papersNamed(`120g历史纸${id}`)).toEqual([{ specification: '120g', isActive: true, outOfStock: true }]);
  expect(errors).toEqual([]);
});

test('新建、改名或启用与启用纸张重名时，提示原因并保留填写内容', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const id = suffix();
  const paperType = `车间纸a${id}`;
  const name = `160g${paperType}`;
  const otherName = `另一种纸${id}`;
  const existing = await seedPaper(name, '160g');
  const other = await seedPaper(otherName, '200g');
  const disabled = await seedPaper(` ${name.toUpperCase()}`, '230g', false);
  const { code } = await withDb(async (db) => (await db.query<{ code: string }>('SELECT code FROM "Material" WHERE id=$1', [existing])).rows[0]!);
  const message = `已存在同名的启用纸张（编码 ${code}，规格 160g）`;
  await loginAsAdmin(page, `${papers}/new`);

  await createPaper(page, paperType, '160');
  await expect(page.getByText('同名同克重纸张已存在，请在纸张管理中使用或检查原记录')).toBeVisible();
  await expect(page.getByLabel('纸张名称', { exact: true })).toHaveValue(paperType);
  await expect(page.getByLabel('克重（g）', { exact: true })).toHaveValue('160');
  expect(await papersNamed(name)).toEqual([{ specification: '160g', isActive: true, outOfStock: false }]);

  await page.goto(`${papers}/${other}`);
  const nameInput = page.getByLabel('物料名称', { exact: true });
  await nameInput.fill(name.toUpperCase());
  await page.getByRole('button', { name: '保存修改', exact: true }).click();
  await expect(nameInput).toHaveAttribute('aria-invalid', 'true');
  await expect(page.locator('#name-message')).toContainText(message);
  await expect(nameInput).toHaveValue(name.toUpperCase());
  expect(await papersNamed(otherName)).toHaveLength(1);

  await page.goto(`${papers}/${disabled}`);
  await page.getByRole('button', { name: '启用物料', exact: true }).click();
  await page.getByRole('alertdialog').getByRole('button', { name: '启用物料', exact: true }).click();
  await expect(page.getByText(message)).toBeVisible();
  expect(await papersNamed(` ${name.toUpperCase()}`)).toEqual([{ specification: '230g', isActive: false, outOfStock: false }]);
  expect(errors).toEqual([]);
});

test('纸张编辑页填写名称和规格后，启用或标记缺货不影响随后保存的内容', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const id = suffix();
  const paperId = await seedPaper(`原名纸${id}`, '160g', false);
  const readPaper = () => withDb(async (db) => (await db.query<{ name: string; specification: string; isActive: boolean; outOfStock: boolean }>(
    'SELECT name,specification,"isActive","outOfStock" FROM "Material" WHERE id=$1', [paperId])).rows[0]);
  const name = page.getByLabel('物料名称', { exact: true });
  const specification = page.getByLabel('规格（选填）', { exact: true });
  await loginAsAdmin(page, `${papers}/${paperId}`);

  await name.fill(`启用后名${id}`);
  await specification.fill('180g');
  await confirmPaperAction(page, '启用物料');
  await expect(page.getByRole('button', { name: '停用物料', exact: true })).toBeVisible();
  await expect(name).toHaveValue(`启用后名${id}`);
  await expect(specification).toHaveValue('180g');
  await page.getByRole('button', { name: '保存修改', exact: true }).click();
  await expect(page.getByText('物料已保存', { exact: true })).toBeVisible();
  expect(await readPaper()).toEqual({ name: `启用后名${id}`, specification: '180g', isActive: true, outOfStock: false });

  await name.fill(`缺货后名${id}`);
  await specification.fill('200g');
  await confirmPaperAction(page, '标记缺货');
  await expect(page.getByRole('button', { name: '恢复供应', exact: true })).toBeVisible();
  await expect(name).toHaveValue(`缺货后名${id}`);
  await expect(specification).toHaveValue('200g');
  await page.getByRole('button', { name: '保存修改', exact: true }).click();
  await expect.poll(readPaper).toEqual({ name: `缺货后名${id}`, specification: '200g', isActive: true, outOfStock: true });

  await confirmPaperAction(page, '恢复供应');
  await expect.poll(readPaper).toMatchObject({ outOfStock: false });
  expect(errors).toEqual([]);
});

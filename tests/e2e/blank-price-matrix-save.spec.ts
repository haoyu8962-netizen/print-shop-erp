import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { expect, test, type Page } from '@playwright/test';
import { assertActivatedE2eDatabase } from '../../scripts/lib/e2e-environment';
import { E2E_PASSWORD, E2E_USERS, login, withDb } from './_helpers';

const exec = promisify(execFile);
const MATRIX_ROUTE = '/owner/rules/customer-pricing?section=blank';

/** 取消计划版本并放弃草稿；create 时再建一份加工费草稿，返回草稿编号。 */
async function resetProcessingDraft(create: boolean): Promise<string> {
  assertActivatedE2eDatabase();
  const { stdout } = await exec(process.execPath, ['--conditions=react-server', '--import', 'tsx', '-e', `
    const {db}=require('./lib/db.ts'); const admin=require('./lib/price/customer-price-book-admin.ts');
    (async()=>{
      const actor=await db.user.findUniqueOrThrow({where:{username:'e2e-owner'}});
      for(const book of await admin.listCustomerPriceBookVersionsAndDrafts()){
        if(book.purpose!=='PROCESSING') continue;
        if(book.status==='SCHEDULED') await admin.cancelScheduledCustomerPriceBook({
          priceBookId:book.id,expectedUpdatedAt:new Date(book.updatedAt),reason:'清理空白封调价测试'},actor);
        if(book.status==='DRAFT') await admin.discardCustomerPriceBookDraft({
          priceBookId:book.id,expectedDraftUpdatedAt:new Date(book.updatedAt)},actor);
      }
      const draft=${create} ? await admin.createCustomerPriceBookDraft({purpose:'PROCESSING',changeReason:'空白封调价保存测试'},actor) : null;
      console.log(JSON.stringify(draft?.id ?? ''));
    })().finally(()=>db.$disconnect());`], { env: process.env });
  return JSON.parse(stdout) as string;
}

/** 每次使用唯一名称，避免与同库其他用例的纸张重名。 */
async function insertPaper(name: string, specification: string): Promise<{ id: string; name: string }> {
  const id = randomUUID();
  await withDb((client) => client.query(
    `INSERT INTO "Material" (id, code, name, category, specification, unit, "updatedAt")
     VALUES ($1, $2, $3, 'PAPER', $4, '张', now())`,
    [id, `E2E-${id.slice(0, 12)}`, name, specification],
  ));
  return { id, name };
}

async function draftBlankPrices(priceBookId: string, marker: string) {
  return withDb(async (client) => (await client.query<{ paper: string; specification: string; amount: string }>(
    `SELECT "triggerCondition"->'paperTypes'->>0 AS paper, "triggerCondition"->'specifications'->>0 AS specification,
       trim_scale(amount)::text AS amount
     FROM "CustomerPriceRule"
     WHERE "priceBookId" = $1 AND "triggerCondition"->'paperTypes'->>0 LIKE $2
     ORDER BY 1, 2`,
    [priceBookId, `%${marker}%`],
  )).rows);
}

async function renamePaper(page: Page, id: string, name: string, specification: string) {
  await page.goto(`/owner/rules/papers/${id}`);
  await page.getByLabel('物料名称', { exact: true }).fill(name);
  await page.getByLabel(/^规格/).fill(specification);
  await page.getByRole('button', { name: '保存修改', exact: true }).click();
  await expect.poll(() => withDb(async (client) =>
    (await client.query<{ name: string }>('SELECT name FROM "Material" WHERE id = $1', [id])).rows[0]?.name)).toBe(name);
}

async function fillPrice(page: Page, name: string, amount: string) {
  const price = page.getByRole('spinbutton', { name, exact: true });
  const save = page.getByRole('button', { name: '保存调价草稿', exact: true });
  // 页面可交互之前填写的内容不会启用保存按钮，清空后重新填写。
  await expect(async () => {
    await price.fill('');
    await price.fill(amount);
    await expect(save).toBeEnabled({ timeout: 1_000 });
  }).toPass();
  return save;
}

test.describe('空白封价格表保存', () => {
  let errors: string[];
  let marker: string;
  let draftId: string;

  test.beforeEach(async ({ page }) => {
    test.setTimeout(180_000);
    errors = [];
    marker = `验收${randomUUID().slice(0, 6)}`;
    page.on('pageerror', (error) => errors.push(error.message));
    draftId = await resetProcessingDraft(true);
  });
  test.afterEach(async () => {
    await resetProcessingDraft(false);
    await withDb((client) => client.query(
      `UPDATE "Material" SET "isActive" = false WHERE category = 'PAPER' AND name LIKE $1`, [`%${marker}%`]));
    expect(errors).toEqual([]);
  });

  test('名称含斜线的纸标明不能定价，其他纸张仍可保存单价', async ({ page }) => {
    const normal = `${marker}乙纸`;
    const slash = `${marker}丙/丁纸`;
    await insertPaper(`160g${normal}`, '160g');
    await insertPaper(`160g${slash}`, '160g');
    await login(page, { from: MATRIX_ROUTE, username: E2E_USERS.owner!.username, password: E2E_PASSWORD });

    const save = await fillPrice(page, `${normal}160g中号封单价`, '0.145');
    await save.click();
    await expect(page.getByText('调价草稿已保存。', { exact: true })).toBeVisible();
    expect(await draftBlankPrices(draftId, marker)).toEqual([
      { paper: `160g${normal}`, specification: '中号封', amount: '0.145' },
    ]);
    await expect(page.getByRole('spinbutton', { name: new RegExp(slash) })).toHaveCount(0);
    await expect(page.getByText(
      `160g${slash}：纸张名称含斜线或竖线，不能单独定价，请到纸张管理修复。`, { exact: true },
    )).toBeVisible();
  });

  test('从价格版本的本次修改返回时，空白封单价框获得焦点', async ({ page }) => {
    const paper = `${marker}戊纸`;
    await insertPaper(`160g${paper}`, '160g');
    await login(page, { from: MATRIX_ROUTE, username: E2E_USERS.owner!.username, password: E2E_PASSWORD });
    const priceName = `${paper}160g大号封单价`;
    await (await fillPrice(page, priceName, '0.215')).click();
    await expect(page.getByText('调价草稿已保存。', { exact: true })).toBeVisible();

    await page.goto(`/owner/rules/price-versions?draft=${draftId}`);
    await page.getByRole('table', { name: '草稿价格变更明细' })
      .getByRole('link', { name: new RegExp(paper) }).first().click();
    await expect(page).toHaveURL(/section=blank&focus=/);
    await expect(page.getByRole('spinbutton', { name: new RegExp(`^${priceName}`) })).toBeFocused();
  });

  test('填价期间纸张改名换克重后，旧页面不能把单价记到新纸张', async ({ page, context }) => {
    const oldName = `${marker}甲纸`;
    const changed = `160g${oldName}的资料已变化，请刷新后重新填写`;
    const newName = `${marker}乙纸`;
    const paper = await insertPaper(`160g${oldName}`, '160g');
    await login(page, { from: MATRIX_ROUTE, username: E2E_USERS.owner!.username, password: E2E_PASSWORD });
    const save = await fillPrice(page, `${oldName}160g大号封单价`, '0.135');
    const adding = await context.newPage();
    adding.on('pageerror', (error) => errors.push(error.message));
    await adding.goto('/owner/rules/customer-pricing/blank/new');
    await adding.getByLabel('纸张', { exact: true }).selectOption({ label: `160g${oldName}` });
    await adding.getByRole('spinbutton', { name: '中号封单价', exact: true }).fill('0.125');

    await renamePaper(await context.newPage(), paper.id, `180g${newName}`, '180g');

    await save.click();
    await expect(page.getByText(changed, { exact: true })).toBeVisible();
    await adding.getByRole('button', { name: '保存纸张与规格价格', exact: true }).click();
    await expect(adding.getByText(changed, { exact: true })).toBeVisible();
    expect(await draftBlankPrices(draftId, marker)).toEqual([]);

    await page.reload();
    await (await fillPrice(page, `${newName}180g大号封单价`, '0.155')).click();
    await expect(page.getByText('调价草稿已保存。', { exact: true })).toBeVisible();
    expect(await draftBlankPrices(draftId, marker)).toEqual([
      { paper: `180g${newName}`, specification: '大号封', amount: '0.155' },
    ]);
  });

  test('编辑纸张时不接受含斜线的新名称，改成普通名称可以保存', async ({ page }) => {
    const paper = await insertPaper(`160g${marker}甲纸`, '160g');
    await login(page, { from: `/owner/rules/papers/${paper.id}`, username: E2E_USERS.owner!.username, password: E2E_PASSWORD });
    const name = page.getByLabel('物料名称', { exact: true });
    const save = page.getByRole('button', { name: '保存修改', exact: true });
    const storedName = () => withDb(async (client) =>
      (await client.query<{ name: string }>('SELECT name FROM "Material" WHERE id = $1', [paper.id])).rows[0]?.name);

    await name.fill(`160g${marker}甲/乙纸`);
    await save.click();
    await expect(page.getByText('纸张名称不能包含斜线或竖线，请为每种纸张分别建立资料', { exact: true })).toBeVisible();
    expect(await storedName()).toBe(paper.name);

    await name.fill(`160g${marker}乙纸`);
    await save.click();
    await expect.poll(storedName).toBe(`160g${marker}乙纸`);
  });
});

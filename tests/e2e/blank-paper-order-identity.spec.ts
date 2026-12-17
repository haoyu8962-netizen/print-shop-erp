import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { expect, test, type Page } from '@playwright/test';
import { assertActivatedE2eDatabase } from '../../scripts/lib/e2e-environment';
import { E2E_PASSWORD, E2E_USERS, login, selectExternalSalesForAdminOrder, withDb } from './_helpers';

const exec = promisify(execFile);
const owner = { username: E2E_USERS.owner!.username, password: E2E_PASSWORD };

/** 通过正式价目服务准备草稿或发布，只写入已确认的一次性数据库。 */
async function priceBook(body: string): Promise<string> {
  assertActivatedE2eDatabase();
  const { stdout } = await exec(process.execPath, ['--conditions=react-server', '--import', 'tsx', '-e', `
    const {db}=require('./lib/db.ts'); const admin=require('./lib/price/customer-price-book-admin.ts');
    (async()=>{
      const actor=await db.user.findUniqueOrThrow({where:{username:'e2e-owner'}});
      const reset=async()=>{for(const book of await admin.listCustomerPriceBookVersionsAndDrafts()){
        if(book.purpose!=='PROCESSING') continue;
        if(book.status==='SCHEDULED') await admin.cancelScheduledCustomerPriceBook({
          priceBookId:book.id,expectedUpdatedAt:new Date(book.updatedAt),reason:'清理纸张建单测试'},actor);
        if(book.status==='DRAFT') await admin.discardCustomerPriceBookDraft({
          priceBookId:book.id,expectedDraftUpdatedAt:new Date(book.updatedAt)},actor);
      }};
      const publish=async id=>{const row=await db.customerPriceBook.findUniqueOrThrow({where:{id}});
        await admin.publishCustomerPriceBookDraft({priceBookId:id,expectedDraftUpdatedAt:row.updatedAt,confirmedHighRisk:true},actor);};
      ${body}
    })().then(value=>console.log(JSON.stringify(value ?? ''))).finally(()=>db.$disconnect());`], { env: process.env });
  return JSON.parse(stdout) as string;
}

const createDraft = () => priceBook(`await reset();
  return (await admin.createCustomerPriceBookDraft({purpose:'PROCESSING',changeReason:'纸张建单测试'},actor)).id;`);

/** 取消计划版本、放弃草稿，并用新版本清空本用例发布的单价。 */
const stopSelling = (marker: string) => priceBook(`await reset();
  const draft=await admin.createCustomerPriceBookDraft({purpose:'PROCESSING',changeReason:'清理纸张建单测试'},actor);
  const row=await db.customerPriceBook.findUniqueOrThrow({where:{id:draft.id}});
  const papers=await db.material.findMany({where:{category:'PAPER',name:{contains:${JSON.stringify(marker)}}}});
  const cleared=await admin.updateBlankPriceMatrixDraft({priceBookId:draft.id,expectedUpdatedAt:row.updatedAt.toISOString(),
    cells:papers.map(paper=>({paperId:paper.id,paperLabel:paper.name,specificationKey:'large',amount:null}))},actor);
  if(cleared.ruleIds.length) await publish(draft.id); else await reset();`);

/** 在「新建纸张与规格价格」页新增 180g 纸张，只填大号封单价；amount 为空时只新增纸张。 */
async function addPaper(page: Page, name: string, amount: string) {
  await page.goto('/owner/rules/customer-pricing/blank/new');
  const form = page.getByRole('form', { name: '新建纸张与规格价格' });
  await expect(async () => {
    await form.getByRole('radio', { name: '新建纸张' }).check();
    await expect(form.getByLabel('纸张名称', { exact: true })).toBeVisible({ timeout: 1_000 });
  }).toPass();
  await form.getByLabel('纸张名称', { exact: true }).fill(name);
  await form.getByLabel('克重（g）', { exact: true }).fill('180');
  await form.getByRole('spinbutton', { name: '大号封单价', exact: true }).fill(amount);
  await form.getByRole('button', { name: '保存纸张与规格价格', exact: true }).click();
  await page.waitForURL((url) => url.searchParams.get('section') === 'blank');
}

async function addPaperAndPublish(page: Page, name: string) {
  const draftId = await createDraft();
  await login(page, { from: '/owner/rules', ...owner });
  await addPaper(page, name, '0.145');
  await priceBook(`await publish(${JSON.stringify(draftId)});`);
}

const choose = (page: Page, group: string, name: string) =>
  page.getByRole('group', { name: group, exact: true }).getByRole('button', { name, exact: true });

async function openAdminOrderForm(page: Page, orderName: string) {
  await page.goto('/orders/new');
  await selectExternalSalesForAdminOrder(page);
  await page.getByRole('textbox', { name: '工单名称', exact: true }).fill(orderName);
  await page.getByRole('textbox', { name: '收货地址', exact: true })
    .fill('测试收货人 13800138000 广东省佛山市南海区测试路1号');
}

test.describe('空白封纸张从录价到建单', () => {
  let errors: string[];
  let marker: string;

  test.beforeEach(async ({ page }) => {
    test.setTimeout(240_000);
    errors = [];
    marker = `验收${randomUUID().slice(0, 6)}`;
    page.on('pageerror', (error) => errors.push(error.message));
  });
  test.afterEach(async () => {
    await stopSelling(marker);
    await withDb((client) => client.query(
      `UPDATE "Material" SET "isActive" = false WHERE category = 'PAPER' AND name LIKE $1`, [`%${marker}%`]));
    expect(errors).toEqual([]);
  });

  test('名称较长的纸张发布单价后，空白封和专版都能保存工单', async ({ page }) => {
    const name = marker.padEnd(29, '纸');
    await addPaperAndPublish(page, name);

    for (const route of ['局部烫金', '专版烫金']) {
      const orderName = `${marker}${route}`;
      await openAdminOrderForm(page, orderName);
      await choose(page, '工单类型', route).click();
      await choose(page, '纸张材质', name).click();
      await choose(page, '规格', '大号封').click();
      await expect(choose(page, '克重', '180g')).toHaveAttribute('aria-pressed', 'true');
      await page.getByRole('button', { name: '保存草稿', exact: true }).click();
      await page.waitForURL(/\/orders\/(?!new\b)[a-z0-9]+$/, { timeout: 45_000 });
      const saved = await withDb(async (client) => (await client.query(
        `SELECT item."paperType", item."paperWeightGsm" FROM "OrderItem" item
         JOIN "Order" o ON o.id = item."orderId" WHERE o."customName" = $1`, [orderName])).rows);
      expect(saved).toEqual([{ paperType: `180g${name}`, paperWeightGsm: 180 }]);
    }
  });

  test('未定价纸张改名后，可以用原名再新增一种纸张', async ({ page }) => {
    const papers = () => withDb(async (client) => (await client.query<{ id: string; code: string; name: string; prices: number }>(
      `SELECT paper.id, paper.code, paper.name, (SELECT count(*)::int FROM "CustomerPriceRule" rule
         WHERE rule."exclusiveGroup" = 'STOCK_BASE' AND rule.name LIKE paper.name || ' %') AS prices
       FROM "Material" paper WHERE paper.category = 'PAPER' AND paper.name LIKE $1 ORDER BY paper."createdAt"`,
      [`%${marker}%`])).rows);
    await createDraft();
    await login(page, { from: '/owner/rules', ...owner });
    await addPaper(page, `${marker}原名`, '');
    const [first] = await papers();
    expect(first).toMatchObject({ name: `180g${marker}原名`, prices: 0 });

    await page.goto(`/owner/rules/papers/${first!.id}`);
    await page.getByLabel('物料名称', { exact: true }).fill(`180g${marker}新名`);
    await page.getByRole('button', { name: '保存修改', exact: true }).click();
    await expect.poll(async () => (await papers())[0]!.name).toBe(`180g${marker}新名`);

    await addPaper(page, `${marker}原名`, '0.145');
    const stored = await papers();
    expect(stored).toEqual([
      { ...first, name: `180g${marker}新名` },
      { id: expect.any(String), code: expect.stringMatching(/^MAT-\d{6}$/), name: `180g${marker}原名`, prices: 1 },
    ]);
    expect(stored[1]!.code).not.toBe(first!.code);
  });

  test('已发布单价的纸张不能只改 X 的大小写，建单选项保持不变', async ({ page }) => {
    const name = `${marker}X纸`;
    await addPaperAndPublish(page, name);
    const stored = () => withDb(async (client) => (await client.query<{ id: string; name: string }>(
      `SELECT id, name FROM "Material" WHERE category = 'PAPER' AND name LIKE $1`, [`%${marker}%`])).rows[0]!);
    const paper = await stored();

    for (const [from, to] of [['X', 'x'], ['X', '×']] as const) {
      await page.goto(`/owner/rules/papers/${paper.id}`);
      await page.getByLabel('物料名称', { exact: true }).fill(paper.name.replace(from, to));
      await page.getByRole('button', { name: '保存修改', exact: true }).click();
      await expect(page.getByText(/^纸张身份仍被产品、价格、用料或历史订单引用/)).toBeVisible();
      expect(await stored()).toEqual(paper);
    }

    await openAdminOrderForm(page, `${marker}大小写`);
    await choose(page, '工单类型', '局部烫金').click();
    await choose(page, '纸张材质', name).click();
    await expect(choose(page, '规格', '大号封')).toHaveAttribute('aria-pressed', 'true');
  });
});

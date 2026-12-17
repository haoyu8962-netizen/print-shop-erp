import { randomUUID } from 'node:crypto';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { addDesignToOrder, createStandardDraftFromPage } from './_order-draft';
import { E2E_PASSWORD, E2E_USERS, login, submitDraftOrderAndWait, withDb } from './_helpers';
import { expectReadableAcrossThemes } from './_viewport-themes';

const NOTICE = '工单有待审核修改申请，处理申请后才能修改费用。';
const facts = (id: string) => withDb(async db => (await db.query<{ revision: number; total: string; due: string | null; charges: number; request: string | null }>(
  `SELECT revision, "totalAmount"::text AS total, to_char("promisedDate",'YYYY-MM-DD') AS due,
    (SELECT count(*)::int FROM "OrderCustomerCharge" c JOIN "CustomerChargeCategory" k ON k.id=c."categoryId"
      WHERE c."orderId"=$1 AND k.code='OTHER_PACKAGING_FEE') AS charges,
    (SELECT status::text FROM "OrderChangeRequest" WHERE "orderId"=$1 ORDER BY "createdAt" DESC LIMIT 1) AS request
   FROM "Order" WHERE id=$1`, [id])).rows[0]!);

async function openPricingTools(page: Page) {
  const pricing = page.locator('#detail-pricing-tools');
  if (await pricing.getAttribute('open') === null) await pricing.locator(':scope > summary').click();
  await expect(pricing).toHaveAttribute('open', '');
}

/** 受控输入在水合前写入会被覆盖，先等组件接管。 */
async function waitForHydration(input: Locator) {
  await expect.poll(() => input.evaluate(element => Object.keys(element).some(key => key.startsWith('__reactProps$')))).toBe(true);
}

async function fillOrderCharge(page: Page) {
  const fees = page.locator('#commercial-fees');
  await fees.locator('summary').filter({ hasText: '添加整单费用' }).click();
  const amount = fees.getByRole('textbox', { name: '整单费用金额', exact: true });
  await expect(amount).toBeVisible();
  await waitForHydration(amount);
  await fees.getByRole('combobox').first().selectOption('OTHER_PACKAGING_FEE');
  await amount.fill('30');
  await fees.getByRole('textbox', { name: '收费说明', exact: true }).fill('加急包装');
  await fees.getByRole('textbox', { name: '原因', exact: true }).fill('客户要求加急包装');
  return fees;
}

test('待审核修改申请期间不能修改整单费用，处理申请后再添加', async ({ page, browser }) => {
  test.setTimeout(240_000);
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await login(page, { username: E2E_USERS.sales.username, password: E2E_PASSWORD, from: '/orders/new' });
  const id = await createStandardDraftFromPage(page, `待审收费 ${randomUUID().slice(0, 8)}`, 1000);
  await addDesignToOrder(id);
  await page.goto(`/orders/${id}`);
  await submitDraftOrderAndWait(page);

  const context = await browser.newContext({ baseURL: test.info().project.use.baseURL });
  try {
    // 管理员先打开详情并填好附加费，销售随后提交延期申请，模拟没有刷新的页面。
    const admin = await context.newPage();
    admin.on('pageerror', error => errors.push(error.message));
    await login(admin, { username: E2E_USERS.owner.username, password: E2E_PASSWORD, from: `/orders/${id}` });
    await openPricingTools(admin);
    const fees = await fillOrderCharge(admin);

    await page.reload();
    const section = page.locator('#change-request');
    await section.getByLabel(/^修改类别/).selectOption('DUE_DATE');
    await section.getByLabel(/^新的承诺交期/).fill('2027-03-03');
    await section.getByLabel('修改原因', { exact: true }).fill('客户推迟收货');
    await section.getByRole('button', { name: /^提交修改申请/ }).click();
    await expect(page.getByRole('button', { name: '撤回申请', exact: true })).toBeVisible();
    const before = await facts(id);
    expect(before).toMatchObject({ due: null, charges: 0, request: 'PENDING' });

    await fees.getByRole('button', { name: '添加费用', exact: true }).click();
    await expect(fees.getByRole('alert')).toHaveText('工单有待审批的修改申请，请先批准、拒绝或撤回申请，再修改费用');
    expect(await facts(id)).toEqual(before);

    await admin.reload();
    await openPricingTools(admin);
    await expect(admin.getByRole('status').filter({ hasText: NOTICE })).toBeVisible();
    await expect(admin.locator('#commercial-fees')).toHaveCount(0);
    await expectReadableAcrossThemes(admin, '#detail-pricing-tools', 'pending-request-fees');

    await admin.getByRole('button', { name: '批准变更', exact: true }).click();
    await admin.getByRole('alertdialog').getByRole('button', { name: '批准', exact: true }).click();
    await expect.poll(() => facts(id)).toMatchObject({ due: '2027-03-03', charges: 0, request: 'APPROVED' });

    await admin.reload();
    await openPricingTools(admin);
    await expect(admin.getByText(NOTICE, { exact: true })).toHaveCount(0);
    const reopened = await fillOrderCharge(admin);
    await reopened.getByRole('button', { name: '添加费用', exact: true }).click();
    await expect.poll(() => facts(id)).toMatchObject({ charges: 1, request: 'APPROVED' });
    const after = await facts(id);
    expect(after.revision).toBeGreaterThan(before.revision);
  } finally { await context.close(); }
  expect(errors).toEqual([]);
});

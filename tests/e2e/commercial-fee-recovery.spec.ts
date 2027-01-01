import { expect, test, type Page, type Route } from '@playwright/test';
import { Client } from 'pg';
import { assertActivatedE2eDatabase } from '../../scripts/lib/e2e-environment';
import { createSubmittedOrderAsAdmin, E2E_PASSWORD, E2E_USERS, getUserIdByUsername, login, withDb } from './_helpers';
import { detachedActionHeaders } from './_action-replay';

async function database() {
  const db = new Client({ connectionString: assertActivatedE2eDatabase().url });
  await db.connect();
  return db;
}

async function fixture() {
  const id = `e2e-fee-recovery-${crypto.randomUUID()}`;
  const salesId = await getUserIdByUsername(E2E_USERS.sales.username);
  const ownerId = await getUserIdByUsername(E2E_USERS.owner.username);
  const db = await database();
  try {
    await db.query(`INSERT INTO "Order" (id,"orderNo","customName","submitterId","submitterRole","settlementType","createdById",status,"pricingStatus","confirmedFee","pricingConfirmedAt","pricingConfirmedById","submittedAt","createdAt","updatedAt")
      VALUES ($1,$1,'费用恢复验收',$2,'SALES','EXTERNAL_SALES',$2,'SUBMITTED','ADMIN_CONFIRMED',0,NOW(),$3,NOW(),NOW(),NOW())`, [id, salesId, ownerId]);
  } finally { await db.end(); }
  return id;
}

async function readCharges(orderId: string) {
  const db = await database();
  try {
    return (await db.query<{ description: string; amount: string; status: string }>(`SELECT description,amount::text,status::text FROM "OrderCustomerCharge" WHERE "orderId"=$1 ORDER BY id`, [orderId])).rows;
  } finally { await db.end(); }
}

async function openFees(page: Page, id: string) {
  await login(page, { username: E2E_USERS.owner.username, password: E2E_PASSWORD, from: `/orders/${id}#commercial-fees` });
  await expect(page.locator('#commercial-fees')).toBeVisible();
}
async function fillManual(page: Page) {
  const fee = page.locator('#commercial-fees');
  // 业主 2026-10-01：「添加整单费用」默认收起（仍挂载）；重新加载后会再次收起，按需展开。
  const add = fee.locator('details').filter({ has: page.locator('summary', { hasText: '添加整单费用' }) }).first();
  if (!(await add.evaluate((details) => (details as HTMLDetailsElement).open))) await add.locator(':scope > summary').click();
  await fee.getByRole('textbox', { name: '整单费用金额', exact: true }).fill('25');
  await fee.getByRole('textbox', { name: '收费说明', exact: true }).fill('网络恢复打样费');
  await fee.getByRole('textbox', { name: '原因', exact: true }).fill('客户确认');
}

test('网关错误和登录过期时保留费用输入，重新登录后在原页提交只记一笔', async ({ page }) => {
  test.setTimeout(90_000);
  const id = await fixture();
  await openFees(page, id);
  const fee = page.locator('#commercial-fees');
  const description = fee.getByRole('textbox', { name: '收费说明', exact: true });
  const add = fee.getByRole('button', { name: '添加费用', exact: true });

  await fillManual(page);
  await page.route(`**/orders/${id}`, (route) => route.request().method() === 'POST'
    ? route.fulfill({ status: 502, contentType: 'text/html', body: '<h1>502</h1>' }) : route.fallback());
  await add.click();
  await expect(fee.getByRole('status')).toContainText('暂时无法确认费用处理结果');
  await expect(description).toHaveValue('网络恢复打样费');
  expect(await readCharges(id)).toHaveLength(0);

  await page.unroute(`**/orders/${id}`);
  await page.reload();
  await fillManual(page);
  const cookies = await page.context().cookies();
  await page.context().clearCookies();
  await add.click();
  await expect(fee.getByRole('alert')).toContainText('登录已过期，内容已保留');
  await expect(fee.getByRole('link', { name: '在新标签页打开登录页', exact: true })).toHaveAttribute('target', '_blank');
  await expect(description).toHaveValue('网络恢复打样费');
  expect(await readCharges(id)).toHaveLength(0);

  await page.context().addCookies(cookies);
  await add.click();
  await expect.poll(async () => (await readCharges(id)).length).toBe(1);
});

for (const committed of [false, true]) {
  test(`${committed ? '费用已入库但响应丢失' : '费用请求未送达'}：保留输入、先核对且不自动重发`, async ({ page }) => {
    test.setTimeout(90_000);
    const id = await fixture();
    const pageErrors: string[] = [];
    page.on('pageerror', (error) => pageErrors.push(error.message));
    await openFees(page, id);
    const fee = page.locator('#commercial-fees');
    await fillManual(page);
    let writes = 0;
    const intercept = async (route: Route) => {
      if (!route.request().headers()['next-action']) return route.continue();
      writes += 1;
      if (committed) {
        const response = await route.fetch({ headers: detachedActionHeaders(route.request()) });
        expect(response.status()).toBe(200);
      }
      await route.abort('failed');
    };
    await page.route(`**/orders/${id}`, intercept);
    await fee.getByRole('button', { name: '添加费用', exact: true }).click();
    await expect(fee.getByRole('status')).toContainText('暂时无法确认费用处理结果');
    await expect(fee.getByRole('textbox', { name: '收费说明', exact: true })).toHaveValue('网络恢复打样费');
    await expect(fee.getByRole('button', { name: '添加费用', exact: true })).toBeDisabled();
    expect(await readCharges(id)).toHaveLength(committed ? 1 : 0);
    if (committed) {
      const screenshotPath = test.info().outputPath('fee-recovery.png');
      await page.screenshot({ path: screenshotPath });
      await test.info().attach('费用结果待核对', { path: screenshotPath, contentType: 'image/png' });
    }

    const popupPromise = page.waitForEvent('popup');
    await fee.getByRole('button', { name: '在新标签页核对费用', exact: true }).click();
    const checkPage = await popupPromise;
    await expect(checkPage.locator('#commercial-fees')).toBeVisible();
    if (committed) await expect(checkPage.locator('#commercial-fees').getByRole('textbox', { name: '收费说明', exact: true }).first()).toHaveValue('网络恢复打样费');
    else expect(await readCharges(id)).toEqual([]);
    await checkPage.close();
    await expect(fee.getByRole('textbox', { name: '收费说明', exact: true })).toHaveValue('网络恢复打样费');
    expect(writes).toBe(1);
    await page.unrouteAll({ behavior: 'wait' });
    await fee.getByRole('button', { name: '核对后重新加载', exact: true }).click();
    await expect(fee.getByRole('status')).toHaveCount(0);
    if (!committed) {
      await fillManual(page);
      await fee.getByRole('button', { name: '添加费用', exact: true }).click();
    }
    await expect.poll(() => readCharges(id)).toEqual([{ description: '网络恢复打样费', amount: '25.00', status: 'FINAL' }]);
    expect(writes).toBe(1);
    expect(pageErrors).toEqual([]);
  });
}

test('详情脚本加载失败后，重新加载按钮能恢复真实页面', async ({ page }) => {
  test.setTimeout(90_000);
  const id = await fixture();
  await login(page, { username: E2E_USERS.owner.username, password: E2E_PASSWORD, from: '/orders?queue=all' });
  let blocked = 0;
  const intercept = async (route: Route) => {
    const response = await route.fetch();
    const source = await response.text();
    if (source.includes('admin-order-detail') && source.includes('工单概览与操作')) {
      blocked += 1;
      await route.abort('failed');
    } else await route.fulfill({ response });
  };
  await page.route('**/_next/static/chunks/*.js', intercept);
  await page.locator(`a[href="/orders/${id}"]`).first().click();
  await expect(page.getByRole('heading', { name: '此页面暂时无法加载', exact: true })).toBeVisible();
  expect(blocked).toBeGreaterThan(0);
  await page.unrouteAll({ behavior: 'wait' });
  await page.getByRole('button', { name: '重新加载页面', exact: true }).click();
  await expect(page.getByTestId('admin-order-detail')).toBeVisible();
  await expect(page.getByRole('heading', { name: '费用恢复验收', exact: true })).toBeVisible();
});

async function readPackagingFee(orderId: string) {
  return withDb(async (db) => (await db.query<{
    total: string; priceRevision: number; description: string; amount: string; reason: string; status: string;
  }>(`SELECT o."totalAmount"::text AS total, o."priceRevision", c.description, c.amount::text, c."overrideReason" AS reason, c.status::text
      FROM "Order" o JOIN "OrderCustomerCharge" c ON c."orderId"=o.id
      JOIN "CustomerChargeCategory" k ON k.id=c."categoryId"
      WHERE o.id=$1 AND k.code='OTHER_PACKAGING_FEE'`, [orderId])).rows);
}

async function addPackagingFee(page: Page) {
  const fee = page.locator('#commercial-fees');
  const add = fee.locator('details').filter({ has: page.locator('summary', { hasText: '添加整单费用' }) }).first();
  await add.locator(':scope > summary').click();
  await add.getByRole('combobox', { name: '费用类型', exact: true }).selectOption({ label: '其他包装费' });
  await add.getByRole('textbox', { name: '整单费用金额', exact: true }).fill('30');
  await add.getByRole('textbox', { name: '收费说明', exact: true }).fill('加固打包费');
  await add.getByRole('textbox', { name: '原因', exact: true }).fill('客户要求加固');
  await add.getByRole('button', { name: '添加费用', exact: true }).click();
}

async function changeAllFees(page: Page, amount: string, reason: string) {
  const editor = page.locator('#admin-fee-editor');
  await editor.getByRole('button', { name: '编辑全部收费', exact: true }).click();
  const row = editor.locator('[data-slot="admin-fee-row"]').filter({ has: page.getByRole('heading', { name: /^加固打包费/ }) });
  await row.getByLabel('收费金额（元）').fill(amount, { timeout: 30_000 });
  await editor.getByLabel('定价依据').fill(reason);
  await editor.getByRole('button', { name: '保存收费', exact: true }).click();
}

test('整单收费改价后，费用明细显示最新金额，修改说明不改变应收', async ({ page }) => {
  test.setTimeout(240_000);
  await login(page, { username: E2E_USERS.owner.username, password: E2E_PASSWORD, from: '/orders/new' });
  const id = await createSubmittedOrderAsAdmin(page, `收费改价 ${crypto.randomUUID()}`);
  await page.goto(`/orders/${id}#commercial-fees`);
  // 准备工单时会刷新页面，WebKit 把中断的请求也报告为页面错误，因此从添加费用开始记录。
  const pageErrors: string[] = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));
  await addPackagingFee(page);
  await expect.poll(() => readPackagingFee(id), { timeout: 20_000 }).toHaveLength(1);
  const [added] = await readPackagingFee(id);
  expect(added.amount).toBe('30.00');
  const baseTotal = Number(added.total) - 30;

  const row = page.locator('#commercial-fees').getByRole('group').filter({ hasText: '管理员已确认' });
  const amount = row.getByRole('textbox', { name: '整单费用金额', exact: true });
  const description = row.getByRole('textbox', { name: '收费说明', exact: true });
  await expect(amount).toHaveValue('30');
  await changeAllFees(page, '55', '重新核定加固费用');
  await expect.poll(async () => (await readPackagingFee(id))[0].amount, { timeout: 20_000 }).toBe('55.00');
  const [repriced] = await readPackagingFee(id);
  expect(Number(repriced.total)).toBe(baseTotal + 55);
  await expect(amount).toHaveValue('55', { timeout: 20_000 });

  await description.fill('加固打包费（含护角）');
  await row.getByRole('button', { name: '保存修改', exact: true }).click();
  await expect.poll(async () => (await readPackagingFee(id))[0].description, { timeout: 20_000 }).toBe('加固打包费（含护角）');
  const [described] = await readPackagingFee(id);
  expect(described).toMatchObject({ amount: '55.00', total: repriced.total, reason: repriced.reason });
  await expect(amount).toHaveValue('55');

  // 填写中途价格又有变化：保留输入并提示核对，确认后只提交改过的内容。
  await description.fill('加固打包费（双层纸箱）');
  await changeAllFees(page, '60', '再次核定加固费用');
  const notice = row.getByRole('status').filter({ hasText: '工单费用已更新' });
  await expect(notice).toContainText('60', { timeout: 20_000 });
  await expect(description).toHaveValue('加固打包费（双层纸箱）');
  await expect(row.getByRole('button', { name: '保存修改', exact: true })).toBeDisabled();
  await row.getByRole('button', { name: '保留我的修改', exact: true }).click();
  await expect(amount).toHaveValue('60');
  await expect(description).toHaveValue('加固打包费（双层纸箱）');
  await row.getByRole('button', { name: '保存修改', exact: true }).click();
  await expect.poll(async () => (await readPackagingFee(id))[0].description, { timeout: 20_000 }).toBe('加固打包费（双层纸箱）');
  expect((await readPackagingFee(id))[0]).toMatchObject({ amount: '60.00', total: (baseTotal + 60).toFixed(2) });

  await row.getByRole('textbox', { name: '移除原因', exact: true }).fill('客户改为自备纸箱');
  await row.getByRole('button', { name: '移除并保留历史', exact: true }).click();
  await page.getByRole('alertdialog').getByRole('button', { name: '移除对客费用', exact: true }).click();
  const removed = page.locator('#commercial-fees').getByRole('group').filter({ hasText: '已移除（保留历史）' });
  await expect(removed.getByRole('definition').nth(1)).toHaveText('客户改为自备纸箱', { timeout: 20_000 });
  expect((await readPackagingFee(id))[0]).toMatchObject({ status: 'WAIVED', amount: '0.00', total: baseTotal.toFixed(2), reason: '客户改为自备纸箱' });
  expect(pageErrors).toEqual([]);
});

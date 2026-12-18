import { randomUUID } from 'node:crypto';
import { test, expect } from '@playwright/test';
import { prepareAssignedProduction } from './_assigned-production';
import { E2E_USERS, E2E_PASSWORD, getUserIdByUsername, login, seedDashboardSnapshot, expectNoNextErrorOverlay, withDb } from './_helpers';

test('analytics filters, detail links, five read-only views and CSV exports work together', async ({ page }) => {
  test.setTimeout(120_000);
  const salesUserId = await getUserIdByUsername(E2E_USERS.sales.username);
  const ownerUserId = await getUserIdByUsername(E2E_USERS.owner.username);
  await seedDashboardSnapshot({ salesUserId, ownerUserId, chartFixture: true });
  await login(page, { from: '/owner/analytics', username: E2E_USERS.owner.username, password: E2E_PASSWORD });
  await expect(page.getByRole('heading', { name: '经营概览', exact: true })).toBeVisible();
  await expect(page.locator('[data-slot="dashboard-chart-deferred"]')).toHaveCount(3);
  await expect(page.locator('svg.recharts-surface').first()).toBeVisible();
  await page.getByRole('button', { name: '提交工单', exact: true }).click();
  await expect(page.getByRole('button', { name: '提交工单', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await page.getByRole('button', { name: '完工工单', exact: true }).click();
  const overviewCsv = await page.request.get('/api/owner/analytics/export');
  expect(overviewCsv.status()).toBe(200); expect(await overviewCsv.text()).toContain('提交工单数');
  for (const [view, label] of [['orders', '订单与收费'], ['costs', '成本与差额'], ['structure', '工艺与纸张'], ['inventory', '采购与库存']]) {
    await page.getByRole('navigation', { name: '经营分析视图' }).getByRole('link', { name: label, exact: true }).click();
    await expect(page).toHaveURL(new RegExp(`view=${view}`));
    await expect(page.locator('[data-slot="analytics-report"]:visible')).toBeVisible();
    const response = await page.request.get(`/api/owner/analytics/export?view=${view}`);
    expect(response.status()).toBe(200); expect(response.headers()['content-type']).toContain('text/csv');
    const csv = await response.text(); expect(csv).toContain(label); expect(csv).toContain('Asia/Shanghai');
    await expectNoNextErrorOverlay(page);
  }
  await page.getByRole('link', { name: '订单与收费', exact: true }).click();
  await page.getByLabel('工单关键词', { exact: true }).fill('NO-SUCH-ANALYTICS-ORDER');
  await page.getByRole('button', { name: '筛选', exact: true }).click();
  await expect(page).toHaveURL(/q=NO-SUCH-ANALYTICS-ORDER/);
  await expect(page.getByRole('navigation', { name: '分析明细分页' })).toContainText('共 0 条');
  await page.reload();
  await expect(page.getByLabel('工单关键词', { exact: true })).toHaveValue('NO-SUCH-ANALYTICS-ORDER');
  await page.getByRole('link', { name: '清除筛选', exact: true }).click();
  await expect(page.getByLabel('工单关键词', { exact: true })).toHaveValue('');
  const details = page.getByRole('region', { name: '工单明细', exact: true });
  const orderLink = details.locator('a[href^="/orders/"]').first();
  const href = await orderLink.getAttribute('href');
  await orderLink.click(); await expect(page).toHaveURL(new RegExp(`${href}$`));
});

test('待核加工费在总览、订单与收费和导出中说明一致，只有快递费待核的工单照常显示加工费', async ({ page }) => {
  test.setTimeout(150_000);
  const data = prepareAssignedProduction<{ salesId: string; freight: { orderNo: string; amount: string }; item: { orderNo: string } }>(`
    const { createExternalDraft, submitWithLatestQuote } = require('./lib/order/__tests__/fixtures/external-order.ts');
    const submitted = async (input) => {
      const orderId = await createExternalDraft(facts.sales, input);
      await submitWithLatestQuote(orderId, facts.sales);
      const order = await db.order.update({ where: { id: orderId }, data: { customName: null, submittedAt: new Date('2026-05-21T04:00:00Z') } });
      return { orderNo: order.orderNo, amount: order.processingAmount.toFixed(2) };
    };
    return { salesId: facts.sales.id,
      freight: await submitted({ quantity: 2200, unitsPerBag: 10 }),
      item: await submitted({ quantity: 1000, unitsPerBag: 1, mixedSecondStyle: true, customSizeSecondStyle: true, isSfCollect: true }) };
  `);
  const query = `from=2026-05-21&to=2026-05-21&sales=${data.salesId}`;
  const hint = '含入袋加工费；1 单待核价，仅含已报价部分';
  await login(page, { from: `/owner/analytics?${query}`, username: E2E_USERS.owner.username, password: E2E_PASSWORD });
  await expect(page.locator('[data-slot="dashboard-charts-deferred"]').getByText(hint, { exact: true })).toBeVisible();

  await page.goto(`/owner/analytics?view=orders&${query}`);
  const report = page.locator('[data-slot="analytics-report"]:visible');
  await expect(report.getByText(hint, { exact: true })).toBeVisible();
  const details = page.getByRole('region', { name: '工单明细', exact: true });
  const amount = (orderNo: string) => details.getByRole('row').filter({ hasText: orderNo }).getByRole('cell').nth(4);
  await expect(amount(data.freight.orderNo)).toContainText(data.freight.amount);
  await expect(amount(data.item.orderNo)).toHaveText('待核对');

  for (const view of ['overview', 'orders']) {
    const response = await page.request.get(`/api/owner/analytics/export?view=${view}&${query}`);
    expect(response.status()).toBe(200);
    const rows = (await response.text()).split('\r\n').map(line => line.slice(1, -1).split('","'));
    const row = (label: string) => rows.find(cells => cells[0] === label) ?? [];
    expect(row('加工费')[2]).toBe(hint);
    expect(row(data.freight.orderNo)[4]).toBe(data.freight.amount);
    expect(row(data.item.orderNo)[4]).toBe('待核对');
  }
  await expectNoNextErrorOverlay(page);
});

test('纸张分布按现行名称合并，点开后的单数、数量和导出与该行一致', async ({ page }) => {
  test.setTimeout(150_000);
  const data = prepareAssignedProduction<{ salesId: string }>(`
    const { createExternalDraft, submitWithLatestQuote } = require('./lib/order/__tests__/fixtures/external-order.ts');
    for (const [quantity, paperType] of [[1000, '160g杂色珠光'], [2000, '160g杂色珠光纸'], [3000, '160g冰白纸']]) {
      const orderId = await createExternalDraft(facts.sales, { quantity, unitsPerBag: 1 });
      await submitWithLatestQuote(orderId, facts.sales);
      await db.order.update({ where: { id: orderId }, data: { submittedAt: new Date('2026-05-22T04:00:00Z') } });
      await db.orderItem.updateMany({ where: { orderId }, data: { paperType } });
    }
    return { salesId: facts.sales.id };
  `);
  const query = `view=structure&from=2026-05-22&to=2026-05-22&sales=${data.salesId}`;
  await login(page, { from: `/owner/analytics?${query}`, username: E2E_USERS.owner.username, password: E2E_PASSWORD });
  const papers = page.getByRole('region', { name: '纸张分布', exact: true });
  const details = page.getByRole('region', { name: '款式明细', exact: true });
  const cells = (name: string) => papers.getByRole('row').filter({ hasText: name }).getByRole('cell');
  await expect(cells('160g杂色珠光纸')).toHaveText(['160g杂色珠光纸', '2', '3000']);
  await expect(cells('160g冰白珠光纸')).toHaveText(['160g冰白珠光纸', '1', '3000']);
  await expect(details.getByText('160g冰白珠光纸', { exact: true })).toBeVisible();

  await papers.getByRole('link', { name: '160g杂色珠光纸', exact: true }).click();
  await expect(page.getByLabel('纸张全称', { exact: true })).toHaveValue('160g杂色珠光纸');
  await expect(cells('160g冰白珠光纸')).toHaveCount(0);
  await expect(cells('160g杂色珠光纸')).toHaveText(['160g杂色珠光纸', '2', '3000']);
  await expect(details.getByText('160g杂色珠光纸', { exact: true })).toHaveCount(2);

  const response = await page.request.get(`/api/owner/analytics/export?${query}&paper=${encodeURIComponent('160g冰白纸')}`);
  expect(response.status()).toBe(200);
  const csv = await response.text();
  expect(csv).toContain('"纸张","160g冰白珠光纸"');
  expect(csv).toContain('"160g冰白珠光纸","1","3000"');
  expect(csv).not.toContain('冰白纸');
  await expectNoNextErrorOverlay(page);
});

test('采购汇总里超过 120 字的供应商全称，点开链接和按名称导出都能筛出该供应商', async ({ page }) => {
  test.setTimeout(90_000);
  const suffix = randomUUID().slice(0, 8);
  const supplierName = `长名称供应商${suffix}`.padEnd(125, '丙');
  await withDb(async (db) => {
    const material = (await db.query<{ id: string }>('SELECT id FROM "Material" ORDER BY "createdAt" LIMIT 1')).rows[0];
    if (!material) throw new Error('隔离库缺少物料');
    await db.query(
      `INSERT INTO "PurchaseOrder" (id,"purchaseNo","supplierCode","supplierName",status,"createdAt","updatedAt")
       VALUES ($1,$2,$3,$4,'ORDERED','2026-04-14T04:00:00Z',now() AT TIME ZONE 'UTC')`,
      [`e2e-long-supplier-${suffix}`, `PO-LONG-${suffix}`, `LONG-${suffix}`, supplierName],
    );
    await db.query(
      `INSERT INTO "PurchaseOrderItem" (id,"purchaseOrderId","materialId",quantity,"unitCost","updatedAt")
       VALUES ($1,$2,$3,7,1,now() AT TIME ZONE 'UTC')`,
      [`e2e-long-supplier-item-${suffix}`, `e2e-long-supplier-${suffix}`, material.id],
    );
  });
  const query = 'view=inventory&from=2026-04-14&to=2026-04-14';
  await login(page, { from: `/owner/analytics?${query}`, username: E2E_USERS.owner.username, password: E2E_PASSWORD });
  await page.getByRole('region', { name: '供应商采购', exact: true }).getByRole('link', { name: supplierName, exact: true }).click();
  await expect(page).toHaveURL((url) => url.searchParams.get('supplier') === supplierName);
  await expect(page.getByLabel('供应商全称', { exact: true })).toHaveValue(supplierName);
  await expect(page.getByRole('alert').filter({ hasText: '筛选条件无效' })).toHaveCount(0);
  await expect(page.getByRole('region', { name: '采购下单明细', exact: true }).getByText(`PO-LONG-${suffix}`, { exact: true })).toBeVisible();

  const response = await page.request.get(`/api/owner/analytics/export?${query}&supplier=${encodeURIComponent(supplierName)}`);
  expect(response.status()).toBe(200);
  expect(await response.text()).toContain(`PO-LONG-${suffix}`);
  const tooLong = await page.request.get(`/api/owner/analytics/export?${query}&supplier=${encodeURIComponent(supplierName.padEnd(129, '丙'))}`);
  expect(tooLong.status()).toBe(400);
  await expectNoNextErrorOverlay(page);
});

test('大额采购的明细、供应商合计与总额在页面和导出中逐分一致', async ({ page }) => {
  test.setTimeout(90_000);
  const suffix = randomUUID().slice(0, 8);
  const supplier = `大额供应商${suffix}`, purchaseId = `e2e-large-${suffix}`;
  await withDb(async db => {
    await db.query('INSERT INTO "Material" (id,code,name,category,unit,"updatedAt") VALUES ($1,$2,$3,\'OTHER\',\'件\',NOW())', [purchaseId, `E2E-LARGE-${suffix}`, `大额物料${suffix}`]);
    await db.query('INSERT INTO "PurchaseOrder" (id,"purchaseNo","supplierCode","supplierName","createdAt","updatedAt") VALUES ($1,$2,$3,$4,\'2026-05-23 04:00:00\',NOW())', [purchaseId, `E2E-LARGE-${suffix}`, `E2E-LARGE-${suffix}`, supplier]);
    for (const [index, quantity, unitCost] of [[1, '1000000001.01', '100001'], [2, '1000000000.01', '900000']]) {
      await db.query('INSERT INTO "PurchaseOrderItem" (id,"purchaseOrderId","materialId",quantity,"unitCost","updatedAt") VALUES ($1,$2,$3,$4,$5,NOW())', [`${purchaseId}-${index}`, purchaseId, purchaseId, quantity, unitCost]);
    }
  });
  const query = `view=inventory&from=2026-05-23&to=2026-05-23&supplier=${encodeURIComponent(supplier)}`;
  await login(page, { from: `/owner/analytics?${query}`, username: E2E_USERS.owner.username, password: E2E_PASSWORD });
  const details = page.getByRole('region', { name: '采购下单明细', exact: true });
  await expect(details.getByRole('row').filter({ hasText: '1000000001.01' }).getByRole('cell').last()).toHaveText('¥ 100,001,000,101,001.01');
  await expect(page.getByRole('region', { name: '供应商采购', exact: true }).getByRole('row').filter({ hasText: supplier }).getByRole('cell').nth(2)).toHaveText('¥ 1,000,001,000,110,001.01');
  await expect(page.locator('[data-slot="analytics-report"]:visible').getByText('¥ 1,000,001,000,110,001.01', { exact: true })).toHaveCount(2);

  const response = await page.request.get(`/api/owner/analytics/export?${query}`);
  expect(response.status()).toBe(200);
  const csv = await response.text();
  expect(csv).toContain('"100001000101001.01"');
  expect(csv).toContain('"采购已知金额","1000001000110001.01"');
  await expectNoNextErrorOverlay(page);
});

test('销售转岗后仍可在筛选中按姓名选到本人，页面与导出都能查到原工单', async ({ page }) => {
  test.setTimeout(150_000);
  const data = prepareAssignedProduction<{ salesId: string; orderNo: string }>(`
    const { createExternalDraft, submitWithLatestQuote } = require('./lib/order/__tests__/fixtures/external-order.ts');
    const orderId = await createExternalDraft(facts.sales, { quantity: 1000, unitsPerBag: 1 });
    await submitWithLatestQuote(orderId, facts.sales);
    const order = await db.order.update({ where: { id: orderId }, data: { customName: null, submittedAt: new Date('2026-05-24T04:00:00Z') } });
    return { salesId: facts.sales.id, orderNo: order.orderNo };
  `);
  const name = `转岗销售${randomUUID().slice(0, 8)}`;
  await withDb(db => db.query('UPDATE "User" SET role=\'WORKER\', "workerType"=\'MACHINE\', "machineType"=\'HAND_PRESS\', "displayName"=$2 WHERE id=$1', [data.salesId, name]));
  await login(page, { from: '/owner/analytics?view=orders&from=2026-05-24&to=2026-05-24', username: E2E_USERS.owner.username, password: E2E_PASSWORD });
  const sales = page.getByRole('combobox', { name: '销售', exact: true });
  await expect(sales.locator('option').filter({ hasText: name })).toHaveCount(1);
  await expect(sales.locator('optgroup[label="已转岗，有历史数据"] option').filter({ hasText: name })).toHaveCount(1);
  await sales.selectOption({ label: name });
  await page.getByRole('button', { name: '筛选', exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`sales=${data.salesId}`));
  await expect(page.getByRole('navigation', { name: '分析明细分页' })).toContainText('共 1 条');
  await expect(page.getByRole('row').filter({ has: page.getByRole('link', { name: data.orderNo, exact: true }) })).toContainText(name);
  await page.reload();
  await expect(sales.locator('option:checked')).toHaveText(name);

  await page.getByRole('navigation', { name: '经营分析视图' }).getByRole('link', { name: '经营总览', exact: true }).click();
  await expect(page.locator('[data-slot="dashboard-chart-ranking-card"]')).toContainText(name);
  await expect(sales.locator('option:checked')).toHaveText(name);

  const response = await page.request.get(`/api/owner/analytics/export?view=orders&from=2026-05-24&to=2026-05-24&sales=${data.salesId}`);
  expect(response.status()).toBe(200);
  expect(await response.text()).toContain(`"${data.orderNo}","${name}"`);
  await expectNoNextErrorOverlay(page);
});

test('analytics rejects invalid ranges and unauthorized CSV sessions', async ({ page }) => {
  const anonymous = await page.request.get('/api/owner/analytics/export');
  expect(anonymous.status()).toBe(401);
  await login(page, { from: '/orders', username: E2E_USERS.sales.username, password: E2E_PASSWORD });
  expect((await page.request.get('/api/owner/analytics/export')).status()).toBe(401);
  await page.context().clearCookies();
  await login(page, { from: '/owner/analytics?from=2026-02-30', username: E2E_USERS.owner.username, password: E2E_PASSWORD });
  await expect(page.getByRole('alert').filter({ hasText: '请选择有效日期' })).toBeVisible();
  await page.getByRole('link', { name: '重新选择筛选' }).click();
  await expect(page.locator('[data-slot="dashboard-chart-deferred"]')).toHaveCount(3);
  expect((await page.request.get('/api/owner/analytics/export?view=orders&sales=a&sales=b')).status()).toBe(400);
});

for (const width of [390, 1280]) test(`analytics keyboard, download recovery and reduced motion at ${width}px`, async ({ page }, testInfo) => {
  test.setTimeout(90_000);
  await page.setViewportSize({ width, height: 844 });
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await login(page, { from: '/owner/analytics?view=orders', username: E2E_USERS.owner.username, password: E2E_PASSWORD });
  const keyword = page.getByLabel('工单关键词', { exact: true });
  await keyword.focus();
  await page.keyboard.type('NO-SUCH-KEYBOARD-ORDER');
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(/q=NO-SUCH-KEYBOARD-ORDER/);
  await expect(page.getByRole('navigation', { name: '分析明细分页' })).toContainText('共 0 条');
  await page.getByRole('link', { name: '清除筛选', exact: true }).focus();
  await page.keyboard.press('Enter');
  await expect(keyword).toHaveValue('');
  const exportButton = page.getByRole('button', { name: '导出当前分析 CSV', exact: true });
  await page.route('**/api/owner/analytics/export?**', route => route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: '测试导出暂不可用' }) }));
  await exportButton.click();
  await expect(page.getByRole('alert').filter({ hasText: /测试导出|无法|失败/ })).toBeVisible();
  await page.unroute('**/api/owner/analytics/export?**');
  let release!: () => void;
  const pause = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/api/owner/analytics/export?**', async route => { await pause; await route.continue(); });
  await exportButton.click();
  await expect(page.getByRole('button', { name: '正在导出…', exact: true })).toBeDisabled();
  const download = page.waitForEvent('download'); release();
  const file = await download;
  expect(file.suggestedFilename()).toMatch(/^analytics-orders-.*\.csv$/);
  await expect(exportButton).toBeEnabled();
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.getByRole('link', { name: '成本与差额', exact: true }).click();
  await expect(page.locator('[data-slot="analytics-report"]:visible')).toBeVisible();
  await page.evaluate(() => { document.documentElement.style.zoom = '2'; });
  await expect(page.getByRole('heading', { name: '经营概览', exact: true })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1)).toBe(true);
  await page.screenshot({ path: testInfo.outputPath('analytics-zoom-200.png'), fullPage: true });
  expect(errors).toEqual([]);
});


test('analytics offers a working CSV fallback without JavaScript', async ({ page, browser, baseURL }) => {
  await login(page, { from: '/owner/analytics', username: E2E_USERS.owner.username, password: E2E_PASSWORD });
  const context = await browser.newContext({ baseURL, storageState: await page.context().storageState(), javaScriptEnabled: false });
  const native = await context.newPage();
  await native.goto('/owner/analytics?view=orders');
  await expect(native.getByRole('heading', { name: '经营分析导出' })).toBeVisible();
  await native.getByLabel('分析内容', { exact: true }).selectOption('orders');
  await native.getByLabel('关键词', { exact: true }).fill('NATIVE-EMPTY-ANALYTICS');
  const downloading = native.waitForEvent('download');
  await native.getByRole('button', { name: '导出 CSV', exact: true }).click();
  expect((await downloading).suggestedFilename()).toMatch(/^analytics-orders-/);
  await context.close();
});

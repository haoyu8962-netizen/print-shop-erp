import { expect, test, type Page } from '@playwright/test';
import { E2E_PASSWORD, login } from './_helpers';
import { assertActivatedE2eDatabase } from '../../scripts/lib/e2e-environment';
import { withLedgerDb } from './release-ledger-fixtures';
import {
  readBomVersions,
  readEmploymentStart,
  readMasterRow,
  seedWorkerWithoutEmploymentStart,
  readPartyState,
  readProductStatusAudits,
  readPurchaseSupplierSnapshot,
  seedMasterDataAdmin,
} from './master-data-fixtures';

const categories = '/owner/rules/product-categories';
const papers = '/owner/rules/papers';
const products = '/owner/rules/product-categories/items';
const crafts = '/owner/rules/crafts';

test.use({ actionTimeout: 15_000, navigationTimeout: 30_000 });
test.beforeEach(() => { assertActivatedE2eDatabase(); });

async function createdId(page: Page, base: string): Promise<string> {
  await expect(page).toHaveURL((url) => url.pathname.startsWith(`${base}/`) && !url.pathname.endsWith('/new'));
  const id = new URL(page.url()).pathname.split('/').at(-1);
  if (!id) throw new Error(`Missing created id for ${base}`);
  return id;
}

async function confirmState(page: Page, action: string, beforeConfirm?: () => Promise<void>) {
  await page.getByRole('button', { name: action, exact: true }).click();
  const dialog = page.getByRole('alertdialog');
  await expect(dialog).toBeVisible();
  await beforeConfirm?.();
  await dialog.getByRole('button', { name: action, exact: true }).click();
  await expect(dialog).toBeHidden();
}

async function createPaper(page: Page, name: string) {
  await page.goto(`${papers}/new`);
  await page.getByLabel('纸张名称', { exact: true }).fill(name);
  await page.getByLabel('克重（g）', { exact: true }).fill('160');
  await page.getByRole('button', { name: '复核新纸张', exact: true }).click();
  await page.getByRole('button', { name: '创建纸张', exact: true }).click();
  return createdId(page, papers);
}

async function createCategory(page: Page, name: string, parentId?: string) {
  await page.goto(`${categories}/new`);
  if (parentId) await page.getByLabel('上级分类', { exact: true }).selectOption(parentId);
  await page.getByLabel('分类名', { exact: true }).fill(name);
  await page.getByLabel('适用计价方式', { exact: true }).selectOption('CUSTOM_FLAT_FOIL');
  await page.getByLabel('排序', { exact: true }).fill('17');
  await page.getByRole('button', { name: '创建分类', exact: true }).click();
  return createdId(page, categories);
}

async function openNewBom(page: Page) {
  await page.goto('/owner/boms/new');
  const another = page.getByRole('button', { name: '另建一单', exact: true });
  await expect(page.locator('#targetType:enabled').or(another)).toBeVisible();
  if (await another.isVisible()) await another.click();
}

async function fillBom(page: Page, productId: string, materialId: string, name: string, version: number) {
  await openNewBom(page);
  await page.getByLabel('适用对象', { exact: true }).selectOption('PRODUCT');
  await page.getByLabel('其他产品', { exact: true }).selectOption(productId);
  await page.getByLabel('用料清单名称', { exact: true }).fill(name);
  await page.getByLabel('版本号', { exact: true }).fill(String(version));
  await page.getByLabel('基准产量', { exact: true }).fill('10');
  await page.locator('select[name="items.0.materialId"]').selectOption(materialId);
  await page.locator('input[name="items.0.quantity"]').fill(version === 1 ? '12.5000' : '13.2500');
  await page.locator('input[name="items.0.remark"]').fill('隔离验收用料');
}

test('账号创建、修改、重置密码与停用生效，既有会话不能继续登录', async ({ page, browser }) => {
  test.setTimeout(90_000);
  const actor = await seedMasterDataAdmin();
  const username = `e2e-account-${actor.suffix}`;
  await login(page, { username: actor.username, password: E2E_PASSWORD, from: '/owner/accounts/new' });
  await page.getByLabel('用户名', { exact: true }).fill(username);
  await page.getByLabel('初始密码', { exact: true }).fill(E2E_PASSWORD);
  await page.getByLabel('姓名', { exact: true }).fill(`验收账号${actor.suffix}`);
  await page.getByLabel('角色', { exact: true }).selectOption('SALES');
  await page.getByRole('button', { name: '创建账号', exact: true }).click();
  const accountId = await createdId(page, '/owner/accounts');
  const original = await readMasterRow('account', accountId);
  expect(original).toMatchObject({ username, role: 'SALES', isActive: true });
  await test.step('大小写不同的重复用户名返回字段错误，原账号保持不变', async () => {
    await page.goto('/owner/accounts/new');
    await page.getByLabel('用户名', { exact: true }).fill(username.toUpperCase());
    await page.getByLabel('初始密码', { exact: true }).fill(E2E_PASSWORD);
    await page.getByLabel('姓名', { exact: true }).fill('不应创建的重复账号');
    await page.getByRole('button', { name: '创建账号', exact: true }).click();
    await expect(page.locator('main')).toContainText('该用户名已被占用');
    await expect(page.getByLabel('用户名', { exact: true })).toHaveAttribute('aria-invalid', 'true');
    await expect(page.getByLabel('用户名', { exact: true })).toHaveValue(username.toUpperCase());
    await expect(page.getByLabel('角色', { exact: true })).toHaveValue('SALES');
    await expect(page).toHaveURL(/\/owner\/accounts\/new$/);
    expect(await readMasterRow('account', accountId)).toEqual(original);
  });
  await page.goto(`/owner/accounts/${accountId}`);
  // Username is an identity: the edit UI only changes the business profile.
  await expect(page.getByLabel('用户名', { exact: true })).toHaveCount(0);
  await page.getByLabel('姓名', { exact: true }).fill(`已修改账号${actor.suffix}`);
  await page.getByLabel('电话（选填）', { exact: true }).fill('13800001234');
  await page.getByRole('button', { name: '保存修改', exact: true }).click();
  await expect.poll(() => readMasterRow('account', accountId)).toMatchObject({
    username, displayName: `已修改账号${actor.suffix}`, phone: '13800001234', isActive: true,
  });
  const newPassword = `E2e-reset-${actor.suffix}-only`;
  await page.getByLabel('新密码', { exact: true }).fill(newPassword);
  await page.getByRole('button', { name: '重置密码', exact: true }).click();
  await expect(page.getByText('密码已重置', { exact: true })).toBeVisible();
  const userContext = await browser.newContext({ baseURL: new URL(page.url()).origin });
  const userPage = await userContext.newPage();
  try {
    await login(userPage, { username, password: newPassword, from: '/orders' });
    await confirmState(page, '停用账号', async () => {
      expect((await readMasterRow('account', accountId))?.isActive).toBe(true);
    });
    await expect.poll(() => readMasterRow('account', accountId)).toMatchObject({
      username, isActive: false, createdAt: original?.createdAt,
    });
    await userPage.goto('/orders');
    await expect(userPage).toHaveURL(/\/login(?:\?|$)/);
    await userPage.getByLabel('用户名', { exact: true }).fill(username);
    await userPage.getByLabel('密码', { exact: true }).fill(newPassword);
    await userPage.getByRole('button', { name: /登录|登 录/ }).click();
    await expect(userPage.getByText('用户名或密码错误', { exact: true })).toBeVisible();
    await expect(userPage).toHaveURL(/\/login(?:\?|$)/);
    await confirmState(page, '激活账号');
    await expect.poll(() => readMasterRow('account', accountId)).toMatchObject({ isActive: true });
    await userContext.clearCookies();
    await login(userPage, { username, password: newPassword, from: '/orders' });
  } finally { await userContext.close(); }
});

test('入职日期为空的师傅只改电话，保存后入职日期仍为空', async ({ page }) => {
  test.setTimeout(90_000);
  const actor = await seedMasterDataAdmin();
  const worker = await seedWorkerWithoutEmploymentStart();
  await login(page, { username: actor.username, password: E2E_PASSWORD, from: `/owner/accounts/${worker.id}` });
  await expect(page.getByLabel('入职日期', { exact: true })).toHaveValue('');
  await page.getByLabel('电话（选填）', { exact: true }).fill('13900005678');
  await page.getByRole('button', { name: '保存修改', exact: true }).click();
  await expect.poll(() => readEmploymentStart(worker.id)).toMatchObject({ phone: '13900005678' });
  expect((await readEmploymentStart(worker.id))?.start).toBeNull();
});

test('客户及供应商维护、停用过滤和已创建采购快照保持一致', async ({ page, context }) => {
  test.setTimeout(120_000);
  const actor = await seedMasterDataAdmin();
  await login(page, { username: actor.username, password: E2E_PASSWORD, from: '/owner/parties/new' });
  await page.getByLabel('类型', { exact: true }).selectOption('CUSTOMER');
  await page.getByLabel('名称', { exact: true }).fill(`验收客户${actor.suffix}`);
  await page.getByLabel('联系人', { exact: true }).fill('验收联系人');
  await page.getByLabel('联系电话', { exact: true }).fill('13800001234');
  await page.getByLabel('收货人', { exact: true }).fill('验收收货人');
  await page.getByLabel('详细地址', { exact: true }).fill('隔离测试地址 1 号');
  await page.getByRole('button', { name: '创建客户/供应商', exact: true }).click();
  const customerId = await createdId(page, '/owner/parties');
  await page.getByLabel('详细地址', { exact: true }).fill('');
  await page.getByRole('button', { name: '保存修改', exact: true }).click();
  await expect(page.getByText('请补全详细地址，或清空全部收货资料').first()).toBeVisible();
  expect((await readPartyState(customerId)).addresses).toMatchObject([{ detail: '隔离测试地址 1 号' }]);
  await page.getByLabel('简称（选填）', { exact: true }).fill(`客户简称${actor.suffix}`);
  await page.getByLabel('详细地址', { exact: true }).fill('隔离测试地址 2 号');
  await page.getByRole('button', { name: '保存修改', exact: true }).click();
  await expect.poll(() => readPartyState(customerId)).toMatchObject({
    party: { type: 'CUSTOMER', shortName: `客户简称${actor.suffix}` },
    contacts: [{ name: '验收联系人', phone: '13800001234', isPrimary: true }],
    addresses: [{ detail: '隔离测试地址 2 号', isDefault: true }],
  });
  const customer = await readPartyState(customerId);
  // DECISIONS 2026-09-13：管理员创建不再录入工单客户及简称，建单页不再提供关联客户下拉与简称回填；
  // 客户主数据的创建 / 停用 / 快照一致性仍由下方断言覆盖。
  await page.goto('/orders/new');
  await expect(page.locator('#customerPartyId')).toHaveCount(0);
  await expect(page.getByLabel('客户名称/简称', { exact: true })).toHaveCount(0);
  await page.goto(`/owner/parties/${customerId}`);
  await confirmState(page, '停用客户/供应商');
  await expect.poll(() => readPartyState(customerId)).toMatchObject({ party: { isActive: false } });
  const disabledCustomer = await readPartyState(customerId);
  expect(disabledCustomer.contacts).toEqual(customer.contacts);
  expect(disabledCustomer.addresses).toEqual(customer.addresses);
  await page.goto('/orders/new');
  await expect(page.locator(`#customerPartyId option[value="${customerId}"]`)).toHaveCount(0);

  const paperId = await createPaper(page, `采购验收纸${actor.suffix}`);
  await page.goto('/owner/parties/new?type=SUPPLIER');
  await page.getByLabel('名称', { exact: true }).fill(`验收供应商${actor.suffix}`);
  await page.getByRole('button', { name: '创建客户/供应商', exact: true }).click();
  const supplierId = await createdId(page, '/owner/parties');
  const supplier = await readPartyState(supplierId);
  expect(supplier.party).toMatchObject({ type: 'SUPPLIER', isActive: true });
  await page.goto('/owner/purchases/new');
  await page.getByLabel('供应商', { exact: true }).selectOption(supplierId);
  await page.getByRole('combobox', { name: '物料', exact: true }).selectOption(paperId);
  await page.getByLabel('采购数量', { exact: true }).fill('10');
  await page.getByRole('button', { name: '创建采购单', exact: true }).click();
  const purchaseId = await createdId(page, '/owner/purchases');
  const purchaseSnapshot = await readPurchaseSupplierSnapshot(purchaseId);
  expect(purchaseSnapshot).toMatchObject({ supplierPartyId: supplierId, supplierName: supplier.party.name, status: 'ORDERED' });
  const stale = await context.newPage();
  try {
    await stale.goto('/owner/purchases/new');
    await stale.getByLabel('供应商', { exact: true }).selectOption(supplierId);
    await stale.getByRole('combobox', { name: '物料', exact: true }).selectOption(paperId);
    await stale.getByLabel('采购数量', { exact: true }).fill('5');
    const staleDraftId = await stale.locator('input[name="draftId"]').inputValue();
    await page.goto(`/owner/parties/${supplierId}`);
    await page.getByLabel('名称', { exact: true }).fill(`已改名供应商${actor.suffix}`);
    await page.getByRole('button', { name: '保存修改', exact: true }).click();
    await expect.poll(() => readPartyState(supplierId)).toMatchObject({ party: { name: `已改名供应商${actor.suffix}` } });
    await page.getByLabel('类型', { exact: true }).selectOption('CUSTOMER');
    await page.getByRole('button', { name: '保存修改', exact: true }).click();
    await expect(page.getByText('该主数据已有采购单关联，不能移除供应商类型；可改为“客户/供应商”', { exact: true })).toBeVisible();
    expect((await readPartyState(supplierId)).party.type).toBe('SUPPLIER');
    await confirmState(page, '停用客户/供应商');
    await expect.poll(() => readPartyState(supplierId)).toMatchObject({ party: { isActive: false } });
    await stale.getByRole('button', { name: '创建采购单', exact: true }).click();
    await expect(stale.getByText('供应商已停用', { exact: true })).toBeVisible();
    await expect(stale).toHaveURL((url) =>
      url.pathname === '/owner/purchases/new' && url.searchParams.get('draft') === staleDraftId);
    await page.goto('/owner/purchases/new');
    await expect(page.locator(`#supplierPartyId option[value="${supplierId}"]`)).toHaveCount(0);
    expect(await readPurchaseSupplierSnapshot(purchaseId)).toEqual(purchaseSnapshot);
    await page.goto(`/owner/purchases/${purchaseId}`);
    await expect(page.locator('main')).toContainText(supplier.party.name);
  } finally { await stale.close(); }
});

test('工艺创建和修改保留编号，停用与启用状态持久化', async ({ page }) => {
  test.setTimeout(90_000);
  const actor = await seedMasterDataAdmin();
  const name = `验收工艺${actor.suffix}`;
  await login(page, { username: actor.username, password: E2E_PASSWORD, from: `${crafts}/new` });
  await page.getByLabel('工艺名', { exact: true }).fill(name);
  await page.getByRole('checkbox', { name: /^外协工艺/ }).check();
  await page.getByLabel('排序', { exact: true }).fill('19');
  await page.getByRole('button', { name: '创建工艺', exact: true }).click();
  const craftId = await createdId(page, crafts);
  const original = await readMasterRow('craft', craftId);
  expect(original).toMatchObject({ name, isOutsource: true, isActive: true });
  const newName = `${name}修订`;
  await page.getByLabel('工艺名', { exact: true }).fill(newName);
  await page.getByLabel('排序', { exact: true }).fill('20');
  await page.getByRole('button', { name: '保存修改', exact: true }).click();
  await expect.poll(() => readMasterRow('craft', craftId)).toMatchObject({ name: newName, code: original?.code, sortOrder: 20 });
  // 业主 2026-09-24：建单一律走外部销售表单，不再提供工厂直单的“附加工艺”
  // 勾选，新建工单页没有可见的工艺选项可断言；启停只核对持久化状态。
  await page.goto(`${crafts}/${craftId}`);
  await confirmState(page, '停用工艺', async () => {
    expect((await readMasterRow('craft', craftId))?.isActive).toBe(true);
  });
  await expect.poll(() => readMasterRow('craft', craftId)).toMatchObject({ isActive: false, code: original?.code });
  await page.goto(`${crafts}/${craftId}`);
  await confirmState(page, '启用工艺');
  await expect.poll(() => readMasterRow('craft', craftId)).toMatchObject({ isActive: true });
});

test('类别、纸张、非空白封产品与 BOM 按不可变边界维护，停用保留明细并阻止下游新选择', async ({ page }) => {
  test.setTimeout(180_000);
  const actor = await seedMasterDataAdmin();
  await login(page, { username: actor.username, password: E2E_PASSWORD, from: `${categories}/new` });
  const parentId = await createCategory(page, `验收父分类${actor.suffix}`);
  const categoryId = await createCategory(page, `验收子分类${actor.suffix}`, parentId);
  const originalCategory = await readMasterRow('category', categoryId);
  const parent = await readMasterRow('category', parentId);
  expect(String(originalCategory?.path).startsWith(`${parent?.path}.`)).toBe(true);
  await expect(page.getByLabel('上级分类', { exact: true })).toHaveCount(0);
  await page.getByLabel('分类名', { exact: true }).fill(`已改名分类${actor.suffix}`);
  await page.getByRole('button', { name: '保存修改', exact: true }).click();
  await expect.poll(() => readMasterRow('category', categoryId)).toMatchObject({ name: `已改名分类${actor.suffix}`, path: originalCategory?.path });

  const paperId = await createPaper(page, `验收纸张${actor.suffix}`);
  const paperName = `已改名纸张${actor.suffix}`;
  await expect(page.getByLabel('单位', { exact: true })).toBeDisabled();
  await page.getByLabel('物料名称', { exact: true }).fill(paperName);
  await page.getByLabel('安全库存（选填）', { exact: true }).fill('2.25');
  await page.getByLabel('参考平均成本（手工维护，选填）', { exact: true }).fill('1.2345');
  await page.getByRole('button', { name: '保存修改', exact: true }).click();
  await expect.poll(() => readMasterRow('paper', paperId)).toMatchObject({ name: paperName, category: 'PAPER', unit: '张', safetyStock: '2.25', averageCost: '1.2345', currentStock: '0.00' });

  await page.goto(`${products}/new`);
  await page.getByLabel('产品结构分类', { exact: true }).selectOption(categoryId);
  await page.getByLabel('产品名称', { exact: true }).fill(`验收组合${actor.suffix}`);
  await page.getByLabel('纸张（选填）', { exact: true }).fill(paperName);
  await page.getByLabel('规格（选填）', { exact: true }).fill('验收中号');
  await page.getByRole('button', { name: '创建产品', exact: true }).click();
  const productId = await createdId(page, products);
  await page.getByLabel('产品名称', { exact: true }).fill(`已改名组合${actor.suffix}`);
  await page.getByRole('button', { name: '保存修改', exact: true }).click();
  await expect.poll(() => readMasterRow('product', productId)).toMatchObject({ name: `已改名组合${actor.suffix}`, categoryNodeId: categoryId, paperType: paperName });

  await fillBom(page, productId, paperId, `验收用料${actor.suffix}第一版`, 1);
  await page.getByRole('button', { name: '创建用料清单', exact: true }).click();
  const bom1 = await createdId(page, '/owner/boms');
  await expect(page.getByRole('button', { name: '保存修改', exact: true })).toHaveCount(0);
  const initialBom = (await readBomVersions(productId))[0];
  expect(initialBom).toMatchObject({ id: bom1, version: 1, baseQuantity: 10, isActive: true, items: [{ materialId: paperId, quantity: '12.5000', remark: '隔离验收用料' }] });
  await fillBom(page, productId, paperId, `验收用料${actor.suffix}第二版`, 2);
  const pendingRequestId = await page.locator('input[name="clientRequestId"]').inputValue();
  await page.getByRole('button', { name: '创建用料清单', exact: true }).click();
  await expect(page.locator('main')).toContainText('该产品已有启用 BOM');
  expect(await readBomVersions(productId)).toEqual([initialBom]);
  await page.goto(`/owner/boms/${bom1}`);
  await confirmState(page, '停用用料清单');
  await expect.poll(() => readBomVersions(productId)).toMatchObject([{ isActive: false }]);
  await page.goto('/owner/boms/new');
  await page.getByRole('button', { name: '继续上次录入', exact: true }).click();
  await expect(page.locator('input[name="clientRequestId"]')).toHaveValue(pendingRequestId);
  await expect(page.getByLabel('其他产品', { exact: true })).toHaveValue(productId);
  await expect(page.getByLabel('用料清单名称', { exact: true })).toHaveValue(`验收用料${actor.suffix}第二版`);
  await expect(page.getByLabel('版本号', { exact: true })).toHaveValue('2');
  await expect(page.locator('select[name="items.0.materialId"]')).toHaveValue(paperId);
  await expect(page.locator('input[name="items.0.quantity"]')).toHaveValue('13.2500');
  await page.getByRole('button', { name: '创建用料清单', exact: true }).click();
  const bom2 = await createdId(page, '/owner/boms');
  const versions = await readBomVersions(productId);
  expect(versions).toHaveLength(2);
  expect(versions[0]).toEqual({ ...initialBom, isActive: false });
  expect(versions[1]).toMatchObject({ id: bom2, version: 2, isActive: true, items: [{ materialId: paperId, quantity: '13.2500' }] });
  await page.goto(`/owner/boms/${bom1}`);
  await confirmState(page, '启用用料清单');
  await expect(page.getByText('该产品已有启用 BOM', { exact: true })).toBeVisible();
  expect(await readBomVersions(productId)).toEqual(versions);

  await page.goto(`${papers}/${paperId}`);
  const paperBeforeDisable = await readMasterRow('paper', paperId);
  await confirmState(page, '停用物料', async () => {
    await expect(page.getByRole('alertdialog')).toContainText(`验收用料${actor.suffix}第二版`);
  });
  await expect.poll(() => readMasterRow('paper', paperId)).toEqual({ ...paperBeforeDisable, isActive: false });
  await page.goto('/owner/boms/new');
  await expect(page.locator(`select[name="items.0.materialId"] option[value="${paperId}"]`)).toHaveCount(0);
  await page.goto(`/owner/boms/${bom2}`);
  await expect(page.getByRole('region', { name: '用料清单物料明细', exact: true })).toContainText(paperName);
  await expect(page.getByRole('region', { name: '用料清单物料明细', exact: true })).toContainText('已停用');

  await page.goto(`${products}/${productId}`);
  await page.getByRole('button', { name: '停用产品', exact: true }).click();
  const productDialog = page.getByRole('alertdialog');
  const deactivate = productDialog.getByRole('button', { name: '确认停用', exact: true });
  await expect(deactivate).toBeDisabled();
  expect((await readMasterRow('product', productId))?.isActive).toBe(true);
  const reason = '隔离验收停用旧组合，保留 BOM 历史';
  await productDialog.getByRole('textbox', { name: '停用理由', exact: true }).fill(reason);
  await deactivate.click();
  await expect.poll(() => readMasterRow('product', productId)).toMatchObject({ isActive: false });
  expect(await readProductStatusAudits(productId)).toEqual([expect.objectContaining({
    action: 'PRODUCT_DEACTIVATE', actorUsername: actor.username,
    before: { isActive: true }, after: { isActive: false },
    requestMetadata: expect.objectContaining({ reason }),
  })]);
  await page.goto('/owner/boms/new');
  await expect(page.locator(`#productId option[value="${productId}"]`)).toHaveCount(0);

  await page.goto(`${categories}/${categoryId}`);
  await confirmState(page, '停用分类');
  await expect.poll(() => readMasterRow('category', categoryId)).toMatchObject({ isActive: false, path: originalCategory?.path });
  await page.goto(`${products}/new`);
  await expect(page.locator(`#categoryNodeId option[value="${categoryId}"]`)).toHaveCount(0);
  await openNewBom(page);
  await page.getByLabel('适用对象', { exact: true }).selectOption('CATEGORY');
  await expect(page.locator(`#categoryNodeId option[value="${categoryId}"]`)).toHaveCount(0);
  expect(await readBomVersions(productId)).toEqual(versions);
});

test('上级分类停用后，新建用料清单的同名子分类仍能按上级区分', async ({ page }) => {
  const actor = await seedMasterDataAdmin();
  const ids = { a: `e2e-bom-cat-a-${actor.suffix}`, b: `e2e-bom-cat-b-${actor.suffix}` };
  const parents = { a: `甲上级${actor.suffix}`, b: `乙上级${actor.suffix}` };
  await withLedgerDb(async (db) => {
    for (const key of ['a', 'b'] as const) {
      const parentPath = `product.e2ebp${key}${actor.suffix}`;
      await db.query(
        `INSERT INTO "ProductCategoryNode" (id,path,name,"legacyCategory","sortOrder","isActive","updatedAt")
         VALUES ($1,$2,$3,'CUSTOM_FLAT_FOIL',900,false,NOW()),($4,$5,$6,'CUSTOM_FLAT_FOIL',901,true,NOW())`,
        [`${ids[key]}-p`, parentPath, parents[key], ids[key], `${parentPath}.e2ebc${key}`, `经典${actor.suffix}`],
      );
    }
  });
  await login(page, { username: actor.username, password: E2E_PASSWORD, from: '/owner/boms/new' });
  await openNewBom(page);
  await page.getByLabel('适用对象', { exact: true }).selectOption('CATEGORY');
  const labels = await page.locator('#categoryNodeId option').allTextContents();
  const matched = labels.filter((label) => label.includes(`经典${actor.suffix}`));
  expect(matched).toHaveLength(2);
  expect(new Set(matched).size).toBe(2);
  expect(matched.some((label) => label.includes(parents.a))).toBe(true);
  expect(matched.some((label) => label.includes(parents.b))).toBe(true);
});

test('分类适用类别被调整后，已有彩印产品仍能保存名称修改', async ({ page }) => {
  const actor = await seedMasterDataAdmin();
  const nodeId = `e2e-cp-node-${actor.suffix}`;
  const productId = `e2e-cp-product-${actor.suffix}`;
  await withLedgerDb(async (db) => {
    await db.query(
      `INSERT INTO "ProductCategoryNode" (id,path,name,"legacyCategory","sortOrder","updatedAt")
       VALUES ($1,$2,$3,'BLANK_STOCK',900,NOW())`,
      [nodeId, `product.e2ecp${actor.suffix}`, `彩印分类${actor.suffix}`],
    );
    await db.query(
      `INSERT INTO "Product" (id,category,"categoryNodeId",name,"updatedAt")
       VALUES ($1,'COLOR_PRINT',$2,$3,NOW())`,
      [productId, nodeId, `原彩印${actor.suffix}`],
    );
  });
  await login(page, { username: actor.username, password: E2E_PASSWORD, from: `${products}/${productId}` });
  await page.getByLabel('产品名称', { exact: true }).fill(`新彩印${actor.suffix}`);
  await page.getByRole('button', { name: '保存修改', exact: true }).click();
  await expect.poll(() => readMasterRow('product', productId)).toMatchObject({
    name: `新彩印${actor.suffix}`,
    category: 'COLOR_PRINT',
    categoryNodeId: nodeId,
  });

  await test.step('分类可以改回与产品一致的彩印', async () => {
    await page.goto(`${categories}/${nodeId}`);
    await page.getByLabel('适用计价方式', { exact: true }).selectOption('COLOR_PRINT');
    await page.getByRole('button', { name: '保存修改', exact: true }).click();
    await expect.poll(() => readMasterRow('category', nodeId)).toMatchObject({ legacyCategory: 'COLOR_PRINT' });
  });

  await test.step('改成与产品不一致的方式时拒绝，并说明可以怎样处理', async () => {
    await page.getByLabel('适用计价方式', { exact: true }).selectOption('BLANK_STOCK');
    await page.getByRole('button', { name: '保存修改', exact: true }).click();
    await expect(page.getByText(
      '该分类下有 1 个彩印产品，不能改为“空白现货”。请保留“彩印”；需要“空白现货”时另建分类。', { exact: true },
    )).toBeVisible();
    expect(await readMasterRow('category', nodeId)).toMatchObject({ legacyCategory: 'COLOR_PRINT' });
  });
});

const readAccountRole = (id: string) => withLedgerDb(async (db) => (await db.query(
  `SELECT "displayName",phone,role,"workerType","machineType","employmentType" FROM "User" WHERE id=$1`, [id],
)).rows[0]);

for (const entry of ['从列表点进', '整页加载'] as const) {
  test(`${entry}账号编辑页，保存成功后在同页再次保存，角色、岗位、主机型和用工类型不变`, async ({ page }) => {
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    const actor = await seedMasterDataAdmin();
    const salesId = `e2e-sales-${actor.suffix}`;
    const workerId = `e2e-worker-${actor.suffix}`;
    await withLedgerDb((db) => db.query(
      `INSERT INTO "User" (id,username,password,role,"displayName","workerType","machineType","employmentType","updatedAt")
       VALUES ($1::text,$1::text::citext,'x','SALES',$3,NULL,NULL,NULL,NOW()),
              ($2::text,$2::text::citext,'x','WORKER',$3,'MACHINE','WINDMILL','FULL_TIME',NOW())`,
      [salesId, workerId, `账号${actor.suffix}`],
    ));
    await login(page, { username: actor.username, password: E2E_PASSWORD, from: '/owner/accounts' });
    const open = async (id: string) => {
      if (entry === '整页加载') {
        await page.goto(`/owner/accounts/${id}`);
      } else {
        await page.goto(`/owner/accounts?q=${id}`);
        await page.locator(`a[href="/owner/accounts/${id}"]:visible`).click();
      }
      await expect(page.getByLabel('姓名', { exact: true })).toHaveValue(`账号${actor.suffix}`);
    };
    const save = async (phone: string, id: string, displayName: string) => {
      await page.getByLabel('姓名', { exact: true }).fill(displayName);
      await page.getByLabel('电话（选填）', { exact: true }).fill(phone);
      await page.getByRole('button', { name: '保存修改', exact: true }).click();
      await expect.poll(() => readAccountRole(id)).toMatchObject({ phone, displayName });
      await expect(page.getByText('账号已保存', { exact: true })).toBeVisible();
    };

    await open(salesId);
    for (const phone of ['13800000001', '13800000002']) {
      await save(phone, salesId, `销售${phone.at(-1)}${actor.suffix}`);
      await expect(page.getByLabel('角色', { exact: true })).toHaveValue('SALES');
      expect(await readAccountRole(salesId)).toMatchObject({ role: 'SALES', workerType: null, machineType: null });
    }

    await open(workerId);
    await page.getByLabel('主机型', { exact: true }).selectOption('HAND_PRESS');
    await page.getByLabel('用工类型', { exact: true }).selectOption('PART_TIME');
    for (const phone of ['13800000003', '13800000004']) {
      await save(phone, workerId, `师傅${phone.at(-1)}${actor.suffix}`);
      await expect(page.getByLabel('角色', { exact: true })).toHaveValue('WORKER');
      await expect(page.getByLabel('岗位类型', { exact: true })).toHaveValue('MACHINE');
      await expect(page.getByLabel('主机型', { exact: true })).toHaveValue('HAND_PRESS');
      await expect(page.getByLabel('用工类型', { exact: true })).toHaveValue('PART_TIME');
      expect(await readAccountRole(workerId)).toMatchObject({
        role: 'WORKER', workerType: 'MACHINE', machineType: 'HAND_PRESS', employmentType: 'PART_TIME',
      });
    }
    expect(errors).toEqual([]);
  });
}

test('产品、产品结构分类和工艺编辑页填写未保存内容后启用，内容保留并能正确保存', async ({ page }) => {
  test.setTimeout(90_000);
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const actor = await seedMasterDataAdmin();
  const s = actor.suffix;
  const ids = { category: `e2e-keep-cat-${s}`, product: `e2e-keep-product-${s}`, craft: `e2e-keep-craft-${s}` };
  await withLedgerDb(async (db) => {
    await db.query(`INSERT INTO "ProductCategoryNode" (id,path,name,"legacyCategory","sortOrder","isActive","updatedAt")
      VALUES ($1,$2,$3,'CUSTOM_FLAT_FOIL',900,false,NOW())`, [ids.category, `product.e2ekeep${s}`, `原分类${s}`]);
    await db.query(`INSERT INTO "Product" (id,category,"categoryNodeId",code,name,specification,"paperType","isActive","updatedAt")
      VALUES ($1,'CUSTOM_FLAT_FOIL',$2,$3,$4,'中号','触感纸',false,NOW())`, [ids.product, ids.category, `KEEP-${s}`, `原产品${s}`]);
    await db.query(`INSERT INTO "Craft" (id,code,name,"isOutsource","sortOrder","isActive","defaultWorkerType","defaultMachineType","inHouseMachineTypes","updatedAt")
      VALUES ($1,$2,$3,false,900,false,'MACHINE','HAND_PRESS','{HAND_PRESS}',NOW())`, [ids.craft, `KEEP-${s}`, `原工艺${s}`]);
  });
  await login(page, { username: actor.username, password: E2E_PASSWORD, from: `${categories}/${ids.category}` });
  const save = page.getByRole('button', { name: '保存修改', exact: true });

  await test.step('产品结构分类', async () => {
    const name = page.getByLabel('分类名', { exact: true });
    await name.fill(`新分类${s}`);
    await confirmState(page, '启用分类');
    await expect(page.getByRole('heading', { name: '停用分类', exact: true })).toBeVisible();
    await expect(name).toHaveValue(`新分类${s}`);
    await save.click();
    await expect.poll(() => readMasterRow('category', ids.category)).toMatchObject({
      name: `新分类${s}`, legacyCategory: 'CUSTOM_FLAT_FOIL', sortOrder: 900, isActive: true,
    });
  });

  await test.step('产品', async () => {
    await page.goto(`${products}/${ids.product}`);
    const name = page.getByLabel('产品名称', { exact: true });
    await name.fill(`新产品${s}`);
    await page.getByLabel('规格（选填）', { exact: true }).fill('大号');
    await page.getByLabel('纸张（选填）', { exact: true }).fill('珠光纸');
    await page.getByRole('button', { name: '启用产品', exact: true }).click();
    await page.getByRole('alertdialog').getByRole('button', { name: '确认启用', exact: true }).click();
    await expect(page.getByRole('heading', { name: '停用产品资料', exact: true })).toBeVisible();
    await expect(name).toHaveValue(`新产品${s}`);
    await save.click();
    await expect.poll(() => readMasterRow('product', ids.product)).toMatchObject({
      name: `新产品${s}`, specification: '大号', paperType: '珠光纸', isActive: true,
    });
    await expect(page.getByText('产品已保存', { exact: true })).toBeVisible();
    await page.getByLabel('规格（选填）', { exact: true }).fill('小号');
    await save.click();
    await expect.poll(() => readMasterRow('product', ids.product)).toMatchObject({
      name: `新产品${s}`, specification: '小号', paperType: '珠光纸', categoryNodeId: ids.category,
    });
  });

  await test.step('工艺', async () => {
    await page.goto(`${crafts}/${ids.craft}`);
    const name = page.getByLabel('工艺名', { exact: true });
    const outsource = page.getByRole('checkbox', { name: /^外协工艺/ });
    await name.fill(`新工艺${s}`);
    await outsource.check();
    await confirmState(page, '启用工艺');
    await expect(page.getByRole('heading', { name: '停用工艺', exact: true })).toBeVisible();
    await expect(name).toHaveValue(`新工艺${s}`);
    await expect(outsource).toBeChecked();
    await save.click();
    await expect.poll(() => readMasterRow('craft', ids.craft)).toMatchObject({ name: `新工艺${s}`, isOutsource: true, isActive: true });
    await page.getByLabel('排序', { exact: true }).fill('901');
    await expect(save).toBeEnabled();
    await save.click();
    await expect.poll(() => readMasterRow('craft', ids.craft)).toMatchObject({ name: `新工艺${s}`, isOutsource: true, sortOrder: 901 });
  });
  expect(errors).toEqual([]);
});

/** 粘贴并替换框内全部文字；给出 after 时接在框内已有的这段文字末尾。 */
async function pasteReceiverText(page: Page, text: string, after = '') {
  const box = page.getByRole('textbox', { name: /粘贴收货信息/ });
  if (after) await expect(box).toHaveValue(after);
  await box.focus();
  await box.evaluate((element, { value, start }) => {
    const textarea = element as HTMLTextAreaElement;
    textarea.setSelectionRange(start, textarea.value.length);
    const clipboardData = new DataTransfer();
    clipboardData.setData('text/plain', value);
    textarea.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }));
    document.execCommand('insertText', false, value);
  }, { value: text, start: after.length });
  await expect(box).toHaveValue(`${after}${text}`);
}

test('往来方名称超过 64 字时只填电话，要求填写联系人并保留已填内容', async ({ page }) => {
  test.setTimeout(90_000);
  const actor = await seedMasterDataAdmin();
  const longName = `长名称单位${actor.suffix}`.padEnd(70, '甲');
  await login(page, { username: actor.username, password: E2E_PASSWORD, from: '/owner/parties/new' });
  await page.getByLabel('类型', { exact: true }).selectOption('CUSTOMER');
  await page.getByLabel('名称', { exact: true }).fill(longName);
  await page.getByLabel('联系电话', { exact: true }).fill('13800005678');
  await page.getByRole('button', { name: '创建客户/供应商', exact: true }).click();
  await expect(page.getByText('名称超过 64 个字，不能作为联系人，请填写联系人').first()).toBeVisible();
  await expect(page).toHaveURL((url) => url.pathname === '/owner/parties/new');
  expect(await withLedgerDb(async (db) => (await db.query('SELECT count(*)::int AS n FROM "Party" WHERE name=$1', [longName])).rows[0].n)).toBe(0);
  await expect(page.getByLabel('联系电话', { exact: true })).toHaveValue('13800005678');
  await page.getByLabel('联系人', { exact: true }).fill('长名称联系人');
  await page.getByRole('button', { name: '创建客户/供应商', exact: true }).click();
  const createdIdValue = await createdId(page, '/owner/parties');
  expect((await readPartyState(createdIdValue)).contacts).toMatchObject([{ name: '长名称联系人', phone: '13800005678' }]);
});

test('往来方早先把超过 64 字的名称写作联系人，原样打开编辑页保存成功', async ({ page }) => {
  test.setTimeout(90_000);
  const actor = await seedMasterDataAdmin();
  const legacyName = `旧长名称单位${actor.suffix}`.padEnd(70, '乙');
  const legacyId = `e2e-long-contact-${actor.suffix}`;
  await withLedgerDb(async (db) => {
    await db.query(
      `INSERT INTO "Party" (id,type,code,name,"updatedAt") VALUES ($1,'CUSTOMER',$2,$3,now() AT TIME ZONE 'UTC')`,
      [legacyId, `LONG-${actor.suffix}`, legacyName],
    );
    await db.query(
      `INSERT INTO "PartyContact" (id,"partyId",name,phone,"isPrimary","updatedAt") VALUES ($1,$2,$3,'13800006789',true,now() AT TIME ZONE 'UTC')`,
      [`${legacyId}-c`, legacyId, legacyName],
    );
  });
  await login(page, { username: actor.username, password: E2E_PASSWORD, from: `/owner/parties/${legacyId}` });
  await expect(page.getByLabel('联系人', { exact: true })).toHaveValue(legacyName);
  await page.getByLabel('简称（选填）', { exact: true }).fill(`长名称简称${actor.suffix}`);
  await page.getByRole('button', { name: '保存修改', exact: true }).click();
  await expect.poll(() => readPartyState(legacyId)).toMatchObject({
    party: { shortName: `长名称简称${actor.suffix}` },
    contacts: [{ name: legacyName, phone: '13800006789', isPrimary: true }],
  });
});

test('从新建采购单链接新建往来方只能选供应商类型，提交客户会被拒绝且不创建', async ({ page }) => {
  test.setTimeout(90_000);
  const actor = await seedMasterDataAdmin();
  const entry = '/owner/parties/new?type=SUPPLIER&returnTo=%2Fowner%2Fpurchases%2Fnew';
  await login(page, { username: actor.username, password: E2E_PASSWORD, from: entry });
  const typeSelect = page.getByLabel('类型', { exact: true });
  await expect(typeSelect.locator('option')).toHaveText(['供应商', '客户/供应商']);
  await expect(typeSelect).toHaveValue('SUPPLIER');

  // 页面不给客户选项；直接提交客户类型时也要在保存前拒绝。
  const customerName = `采购入口客户${actor.suffix}`;
  await page.getByLabel('名称', { exact: true }).fill(customerName);
  await typeSelect.evaluate((select: HTMLSelectElement) => {
    select.add(new Option('客户', 'CUSTOMER'));
    select.value = 'CUSTOMER';
  });
  await page.getByRole('button', { name: '创建客户/供应商', exact: true }).click();
  await expect(page.getByText('采购只能使用供应商或客户/供应商，请调整类型').first()).toBeVisible();
  await expect(page).toHaveURL((url) => url.pathname === '/owner/parties/new');
  expect(await withLedgerDb(async (db) => (await db.query('SELECT count(*)::int AS n FROM "Party" WHERE name=$1', [customerName])).rows[0].n)).toBe(0);

  const bothName = `采购入口两用${actor.suffix}`;
  await page.goto(entry);
  await page.getByLabel('名称', { exact: true }).fill(bothName);
  await page.getByLabel('类型', { exact: true }).selectOption('BOTH');
  await page.getByRole('button', { name: '创建客户/供应商', exact: true }).click();
  await expect(page).toHaveURL((url) => url.pathname === '/owner/purchases/new' && Boolean(url.searchParams.get('supplierPartyId')));
  const bothId = new URL(page.url()).searchParams.get('supplierPartyId')!;
  expect((await readPartyState(bothId)).party).toMatchObject({ type: 'BOTH', name: bothName });
  await expect(page.getByText('供应商已创建').first()).toBeVisible();
  await expect(page.getByLabel('供应商', { exact: true })).toHaveValue(bothId);
});

test('往来方默认收货地址：先粘贴省份再补粘贴其余地址，保存的省份与详细地址一致', async ({ page }) => {
  test.setTimeout(90_000);
  const actor = await seedMasterDataAdmin();
  await login(page, { username: actor.username, password: E2E_PASSWORD, from: '/owner/parties/new' });
  await page.getByLabel('类型', { exact: true }).selectOption('CUSTOMER');
  await page.getByLabel('名称', { exact: true }).fill(`分次粘贴客户${actor.suffix}`);
  const address = { 省份: '广东', 城市: '广州市', 区县: '越秀区', 详细地址: '旧街1号' };
  for (const [label, value] of Object.entries(address)) await page.getByLabel(label, { exact: true }).fill(value);
  const expectAddress = async (expected: Record<string, string>) => {
    for (const [label, value] of Object.entries(expected)) {
      await expect(page.getByLabel(label, { exact: true })).toHaveValue(value);
    }
  };
  const notice = page.getByText('只识别到省份“浙江”', { exact: false });
  await pasteReceiverText(page, '王五 13800138000 浙江');
  await expect(notice).toBeVisible();
  await expectAddress({ ...address, 收货人: '王五', 收货电话: '13800138000' });
  await pasteReceiverText(page, '浙江省');
  await expect(notice).toBeVisible();
  await expectAddress(address);
  await pasteReceiverText(page, '杭州市西湖区新路9号', '浙江省');
  await expect(notice).toHaveCount(0);
  await expectAddress({ 省份: '浙江', 城市: '', 区县: '', 详细地址: '杭州市西湖区新路9号' });
  await page.getByRole('button', { name: '创建客户/供应商', exact: true }).click();
  const id = await createdId(page, '/owner/parties');
  const { addresses } = await readPartyState(id);
  expect(addresses).toMatchObject([{ province: '浙江', detail: '杭州市西湖区新路9号' }]);
  expect(addresses[0]!.city || null).toBeNull();
  expect(addresses[0]!.district || null).toBeNull();
});

test('往来方默认收货地址：粘贴只有省份或街道名的文字，不改写已填的省市区和详细地址', async ({ page }) => {
  test.setTimeout(90_000);
  const actor = await seedMasterDataAdmin();
  await login(page, { username: actor.username, password: E2E_PASSWORD, from: '/owner/parties/new' });
  await page.getByLabel('类型', { exact: true }).selectOption('CUSTOMER');
  await page.getByLabel('名称', { exact: true }).fill(`粘贴地址客户${actor.suffix}`);
  await page.getByLabel('省份', { exact: true }).fill('广东');
  await page.getByLabel('城市', { exact: true }).fill('广州市');
  await page.getByLabel('区县', { exact: true }).fill('越秀区');
  await page.getByLabel('详细地址', { exact: true }).fill('旧街1号');
  await page.getByLabel('收货人', { exact: true }).fill('验收收货人');
  await pasteReceiverText(page, '北京路88号');
  await expect(page.getByLabel('省份', { exact: true })).toHaveValue('广东');
  await expect(page.getByLabel('城市', { exact: true })).toHaveValue('广州市');
  await expect(page.getByLabel('区县', { exact: true })).toHaveValue('越秀区');
  await expect(page.getByLabel('详细地址', { exact: true })).toHaveValue('北京路88号');
  await pasteReceiverText(page, '浙江省');
  await expect(page.getByLabel('省份', { exact: true })).toHaveValue('广东');
  await expect(page.getByLabel('城市', { exact: true })).toHaveValue('广州市');
  await expect(page.getByLabel('区县', { exact: true })).toHaveValue('越秀区');
  await expect(page.getByLabel('详细地址', { exact: true })).toHaveValue('北京路88号');
  await expect(page.getByText('只识别到省份“浙江”', { exact: false })).toBeVisible();
  await page.getByRole('button', { name: '创建客户/供应商', exact: true }).click();
  const id = await createdId(page, '/owner/parties');
  expect((await readPartyState(id)).addresses).toMatchObject([
    { province: '广东', city: '广州市', district: '越秀区', detail: '北京路88号' },
  ]);
});

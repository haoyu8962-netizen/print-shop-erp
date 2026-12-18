import AxeBuilder from '@axe-core/playwright';
import { open } from 'node:fs/promises';
import { Client } from 'pg';
import { expect, test, type Page } from '@playwright/test';
import { E2E_PASSWORD, E2E_USERS, login, openFirstOrderItemEditor, selectExternalSalesForAdminOrder, withDb } from './_helpers';

for (const role of ['owner', 'sales'] as const) {
  test(`${role} 设计、规格和批量工单互相独立并保留编辑内容`, async ({ page }) => {
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await login(page, { username: E2E_USERS[role].username, password: E2E_PASSWORD, from: '/orders/new' });
    await openFirstOrderItemEditor(page);
    const files = page.locator('[data-slot="order-design-section"]').getByRole('region', { name: '设计图与设计文件', exact: true });
    await expect(files.getByText('当前设计款共用', { exact: true })).toBeVisible();
    await expect(files.locator('input[type="file"]')).toHaveCount(2);
    const specificationSection = page.locator('[data-slot="order-specification-section"]');
    await expect(specificationSection.locator('input[type="file"]')).toHaveCount(0);
    const fileBox = await files.getByRole('button', { name: '拖放或选择第 1 款 CDR 文件', exact: true }).boundingBox();
    // 业主 2026-09-27：上传区改紧凑，仍保留完整拖放区域。
    expect(fileBox?.height).toBeGreaterThanOrEqual(80);
    expect(fileBox?.height).toBeLessThanOrEqual(96);
    // 包装是整单区域，在设计款卡片之外（DECISIONS 2026-09-23）。
    const packaging = page.locator('[data-slot="order-packaging-section"]').getByRole('region', { name: '包装', exact: true });
    await expect(page.locator('[data-slot="order-design-section"]').getByRole('region', { name: '包装', exact: true })).toHaveCount(0);
    if (role === 'owner') {
      await expect(packaging.getByRole('group', { name: '包装组 1 单价', exact: true })).toBeVisible();
      await expect(page.locator('[data-slot="order-design-section"]').getByRole('group', { name: '包装组 1 单价', exact: true })).toHaveCount(0);
    } else {
      await expect(page.getByRole('region', { name: '收费与其他要求', exact: true })).toHaveCount(0);
    }
    const paperChoices = page.getByRole('group', { name: '纸张材质', exact: true });
    await expect(paperChoices.getByRole('button', { name: '珠光闪红', exact: true })).toHaveCount(0);
    await paperChoices.getByRole('button', { name: '暗红珠光纸', exact: true }).click();
    await expect(paperChoices.getByRole('button', { name: '暗红珠光纸', exact: true })).toHaveAttribute('aria-pressed', 'true');
    await expect(page.locator('[data-slot="order-form-rail"]').getByText('机烫费', { exact: true })).toBeVisible();

    await page.getByRole('textbox', { name: '工单名称', exact: true }).fill('批量第一单');
    await page.getByRole('group', { name: '纸张材质', exact: true }).getByRole('button', { name: '艳红珠光纸', exact: true }).click();
    await page.locator('[data-slot="order-form-b"] input[type="file"]').last().setInputFiles({ name: 'shared-design.cdr', mimeType: 'application/octet-stream', buffer: Buffer.from('fixture-design-file') });
    await page.getByRole('button', { name: '＋ 添加规格', exact: true }).click();
    await expect(page.getByText('shared-design.cdr', { exact: false })).toBeVisible();
    await expect(page.getByRole('tablist', { name: '规格明细' }).getByRole('tab', { selected: true })).toHaveCount(1);
    await page.getByRole('group', { name: '规格', exact: true }).getByRole('button', { name: '西封大号', exact: true }).click();
    await page.getByRole('spinbutton', { name: '数量', exact: true }).fill('100');
    const specs = page.getByRole('tablist', { name: '规格明细' });
    await expect(specs.getByRole('tab', { name: /· 100 个/ })).toBeVisible();
    const designPanel = page.getByRole('tabpanel').filter({ has: page.getByRole('tablist', { name: '规格明细' }) });
    const specPanel = designPanel.getByRole('tabpanel');
    await expect(specPanel.getByRole('spinbutton', { name: '数量', exact: true })).toHaveValue('100');
    await expect(specPanel.getByText('shared-design.cdr', { exact: false })).toHaveCount(0);
    await expect(designPanel.getByText('shared-design.cdr', { exact: false })).toBeVisible();
    // One packaging row per specification; changing one row must not reset the other.
    await expect(specPanel.getByRole('button', { name: '不包装', exact: true })).toHaveCount(0);
    const rowTypes = packaging.getByRole('combobox', { name: '包装类型', exact: true });
    await expect(rowTypes).toHaveCount(2);
    await rowTypes.nth(1).selectOption('UNPACKED');
    await expect(rowTypes.nth(0)).toHaveValue('BAG');
    await expect(packaging.getByRole('group', { name: '包装类型', exact: true }).getByRole('button', { name: '入袋', exact: true })).toHaveAttribute('aria-pressed', 'false');
    await specs.getByRole('tab').first().click();
    await expect(specPanel.getByRole('spinbutton', { name: '数量', exact: true })).toHaveValue('1000');
    await specs.getByRole('tab').first().press('ArrowRight');
    await expect(specs.getByRole('tab').nth(1)).toBeFocused();
    await expect(specs.getByRole('tab').nth(1)).toHaveAttribute('aria-selected', 'true');
    await expect(rowTypes.nth(1)).toHaveValue('UNPACKED');
    await expect(specPanel.getByRole('spinbutton', { name: '数量', exact: true })).toHaveValue('100');
    await page.getByRole('button', { name: '＋ 添加规格', exact: true }).click();
    await page.getByRole('button', { name: '移除当前规格', exact: true }).click();
    await expect(specs.getByRole('tab', { name: /· \d+ 个/ })).toHaveCount(2);
    await page.getByRole('button', { name: '＋ 添加设计款', exact: true }).click();
    await expect(page.getByRole('tablist', { name: '设计款' }).getByRole('tab')).toHaveCount(2);
    await expect(specs.getByRole('tab', { name: /· \d+ 个/ })).toHaveCount(1);
    await expect(page.getByText('shared-design.cdr', { exact: false })).toHaveCount(0);
    const designs = page.getByRole('tablist', { name: '设计款', exact: true });
    await designs.getByRole('tab').last().press('Home');
    await expect(designs.getByRole('tab').first()).toHaveAttribute('aria-selected', 'true');
    await expect(page.getByText('shared-design.cdr', { exact: false })).toBeVisible();
    await page.getByRole('button', { name: /编辑设计款 1 · 西封大号.*100 个/ }).click();
    await expect(specs.getByRole('tab', { selected: true })).toContainText('100 个');
    if (role === 'sales') await expect(page.getByRole('button', { name: '人工定价', exact: true })).toHaveCount(0);
    await page.getByRole('button', { name: '＋ 添加工单', exact: true }).click();
    await page.getByRole('textbox', { name: '工单名称', exact: true }).fill('批量第二单');
    await expect(page.getByRole('tablist', { name: '设计款' }).getByRole('tab')).toHaveCount(1);
    await page.getByRole('navigation', { name: '待建工单' }).getByRole('button', { name: '工单 1', exact: true }).click();
    await expect(page.getByRole('textbox', { name: '工单名称', exact: true })).toHaveValue('批量第一单');
    await expect(page.getByRole('tablist', { name: '设计款' }).getByRole('tab')).toHaveCount(2);
    await expect(page.getByText('shared-design.cdr', { exact: false })).toBeVisible();
    await page.getByRole('navigation', { name: '待建工单' }).getByRole('button', { name: '工单 2', exact: true }).click();
    await expect(page.getByRole('textbox', { name: '工单名称', exact: true })).toHaveValue('批量第二单');
    expect(errors).toEqual([]);
  });
}


test('建单可选择 150 MB 和正好 200 MB 的 CDR，超过 200 MB 一个字节时说明上限', async ({ page }, testInfo) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const megabyte = 1024 * 1024;
  const sparseFile = async (name: string, bytes: number) => {
    const path = testInfo.outputPath(name);
    const handle = await open(path, 'w');
    await handle.truncate(bytes);
    await handle.close();
    return path;
  };
  await login(page, { username: E2E_USERS.sales.username, password: E2E_PASSWORD, from: '/orders/new' });
  await openFirstOrderItemEditor(page);
  const files = page.locator('[data-slot="order-design-section"]').getByRole('region', { name: '设计图与设计文件', exact: true });
  const cdrInput = files.locator('input[type="file"]').last();
  await cdrInput.setInputFiles([await sparseFile('medium-source.cdr', 150 * megabyte), await sparseFile('limit-source.cdr', 200 * megabyte)]);
  const removeCdr = (name: string) => files.getByRole('button', { name: `移除第 1 款 CDR 文件 ${name}`, exact: true });
  await expect(files.getByText(/文件过大/)).toHaveCount(0);
  await expect(removeCdr('medium-source.cdr')).toBeVisible();
  await expect(removeCdr('limit-source.cdr')).toBeVisible();
  await cdrInput.setInputFiles(await sparseFile('oversized-source.cdr', 200 * megabyte + 1));
  await expect(files.getByText('oversized-source.cdr：文件过大，上限 200 MB', { exact: true })).toBeVisible();
  await expect(removeCdr('oversized-source.cdr')).toHaveCount(0);
  await expect(removeCdr('limit-source.cdr')).toBeVisible();
  expect(errors).toEqual([]);
});

test('管理员按材料和克重限制规格，切换克重后报价正常', async ({ page }) => {
  await login(page, { username: E2E_USERS.owner.username, password: E2E_PASSWORD, from: '/orders/new' });
  await openFirstOrderItemEditor(page);
  const form = page.locator('[data-slot="order-form-b"]');
  await form.getByRole('group', { name: '纸张材质', exact: true }).getByRole('button', { name: '杂色珠光纸', exact: true }).click();
  await expect(form.getByRole('group', { name: '规格', exact: true }).getByRole('button', { name: '西封大号', exact: true })).toBeDisabled();
  await form.getByRole('group', { name: '纸张材质', exact: true }).getByRole('button', { name: '红卡纸', exact: true }).click();
  await form.getByRole('group', { name: '克重', exact: true }).getByRole('button', { name: '230g', exact: true }).click();
  await expect(page.locator('form[aria-busy]')).toHaveAttribute('aria-busy', 'false');
  await expect(form.getByRole('group', { name: '克重', exact: true }).getByRole('button', { name: '230g', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByText(/纸张名称与克重冲突|规格与建单产品.*不一致/)).toHaveCount(0);
});

/** 同一设计款的大号、中号各 1000 个，材料为艳红珠光纸，当前选中大号。 */
async function fillLargeAndMediumDesign(page: Page, name: string) {
  await login(page, { username: E2E_USERS.owner.username, password: E2E_PASSWORD, from: '/orders/new' });
  await openFirstOrderItemEditor(page);
  await selectExternalSalesForAdminOrder(page);
  await page.getByRole('textbox', { name: '工单名称', exact: true }).fill(name);
  await page.getByRole('textbox', { name: '收货地址', exact: true }).fill('张三 13800138000 广东省佛山市测试路一号');
  await page.getByRole('group', { name: '纸张材质', exact: true }).getByRole('button', { name: '艳红珠光纸', exact: true }).click();
  await page.getByRole('button', { name: '＋ 添加规格', exact: true }).click();
  await page.getByRole('group', { name: '规格', exact: true }).getByRole('button', { name: '中号封', exact: true }).click();
  const specs = page.getByRole('tablist', { name: '规格明细' }).getByRole('tab');
  await expect(specs.nth(1)).toContainText('中号封');
  await specs.first().click();
  await expect(specs.first()).toContainText('大号封');
}

async function savedDesignItems(name: string) {
  return withDb(async (db) => (await db.query<{
    pricingRoute: string; specification: string; width: number; height: number; paperType: string; quantity: number;
  }>(`SELECT i."pricingRoute", i.specification, i."actualWidthMm"::float8 AS width, i."actualHeightMm"::float8 AS height, i."paperType", i.quantity
      FROM "Order" o JOIN "OrderItem" i ON i."orderId"=o.id WHERE o."customName"=$1 ORDER BY i.sequence`, [name])).rows);
}

test('同设计款换成不供应中号的纸张时，保存后各规格仍为原尺寸和原纸张', async ({ page }) => {
  const name = `换纸保留规格 ${Date.now()}`;
  await fillLargeAndMediumDesign(page, name);
  await page.getByRole('group', { name: '纸张材质', exact: true }).getByRole('button', { name: '杂色珠光纸', exact: true }).click();
  await page.getByRole('button', { name: '保存草稿', exact: true }).click();
  await expect.poll(() => savedDesignItems(name)).toEqual([
    { pricingRoute: 'STOCK_BLANK', specification: '大号封90×165', width: 90, height: 165, paperType: '160g珠光艳闪', quantity: 1000 },
    { pricingRoute: 'STOCK_BLANK', specification: '中号封80×115', width: 80, height: 115, paperType: '160g珠光艳闪', quantity: 1000 },
  ]);
});

test('同设计款切换工单类型时，各规格保留原尺寸；类型不提供这些规格时不更改', async ({ page }) => {
  const name = `换类型保留规格 ${Date.now()}`;
  await fillLargeAndMediumDesign(page, name);
  const types = page.getByRole('group', { name: '工单类型', exact: true });
  await types.getByRole('button', { name: '专版烫金', exact: true }).click();
  await expect(types.getByRole('button', { name: '专版烫金', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await types.getByRole('button', { name: '彩印', exact: true }).click();
  await page.getByRole('button', { name: '保存草稿', exact: true }).click();
  await expect.poll(() => savedDesignItems(name)).toMatchObject([
    { pricingRoute: 'CUSTOM_SINGLE_FLAT_FOIL', specification: '大号封90×165', width: 90, height: 165, quantity: 1000 },
    { pricingRoute: 'CUSTOM_SINGLE_FLAT_FOIL', specification: '中号封80×115', width: 80, height: 115, quantity: 1000 },
  ]);
});

test('未更换的纸张、克重和工单类型在选项下方说明原因，移除规格后可以更换', async ({ page }) => {
  test.setTimeout(120_000);
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const name = `选择提示 ${Date.now()}`;
  await fillLargeAndMediumDesign(page, name);
  const choice = (group: string, option: string) =>
    page.getByRole('group', { name: group, exact: true }).getByRole('button', { name: option, exact: true });
  const issue = page.locator('[data-slot="order-form-editor"]').getByRole('alert');

  await choice('纸张材质', '杂色珠光纸').click();
  await expect(issue).toHaveCount(1);
  await expect(issue).toContainText('「中号封80×115」没有所选纸张');
  await expect(issue).toContainText('请先移除或调整这些规格，或添加设计款分开填写。');
  await expect(issue).toBeInViewport();
  await expect(choice('纸张材质', '艳红珠光纸')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByRole('tablist', { name: '规格明细' }).getByRole('tab')).toHaveText([/大号封/, /中号封/]);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  for (const [width, height] of [[320, 568], [375, 667], [1280, 800]]) {
    await page.setViewportSize({ width, height });
    for (const theme of ['light', 'dark']) {
      await page.evaluate((value) => document.documentElement.classList.toggle('dark', value === 'dark'), theme);
      await issue.scrollIntoViewIfNeeded();
      await expect.poll(() => page.evaluate(() => document.getAnimations()
        .filter((animation) => animation.playState === 'running' || animation.pending).length)).toBe(0);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
      const { violations } = await new AxeBuilder({ page })
        .include('[data-slot="order-form-editor"]').withTags(['wcag2a', 'wcag2aa', 'wcag21aa']).analyze();
      expect(violations).toEqual([]);
      await page.screenshot({ path: test.info().outputPath(`selection-issue-${theme}-${width}.png`) });
    }
  }
  await page.evaluate(() => document.documentElement.classList.remove('dark'));

  await choice('纸张材质', '红卡纸').click();
  await expect(issue).toHaveCount(0);
  await choice('克重', '230g').click();
  await expect(choice('克重', '230g')).toHaveAttribute('aria-pressed', 'true');

  await choice('工单类型', '彩印').click();
  await expect(issue).toContainText('「大号封90×165」「中号封80×115」不能改为所选工单类型');
  await expect(issue).toBeInViewport();
  await expect(choice('工单类型', '局部烫金')).toHaveAttribute('aria-pressed', 'true');

  await choice('纸张材质', '杂色珠光纸').click();
  await page.getByRole('tablist', { name: '规格明细' }).getByRole('tab').last().click();
  await expect(issue).toContainText('「中号封80×115」没有所选纸张');
  await page.getByRole('button', { name: '移除当前规格', exact: true }).click();
  await expect(issue).toHaveCount(0);
  await choice('纸张材质', '杂色珠光纸').click();
  await expect(choice('纸张材质', '杂色珠光纸')).toHaveAttribute('aria-pressed', 'true');
  await page.getByRole('button', { name: '保存草稿', exact: true }).click();
  await expect.poll(() => savedDesignItems(name)).toEqual([
    { pricingRoute: 'STOCK_BLANK', specification: '大号封90×165', width: 90, height: 165, paperType: '160g杂色珠光', quantity: 1000 },
  ]);
  expect(errors).toEqual([]);
});

test('重选当前工单类型或从寄样返回后，保存的尺寸和颜色不变，收货资料随寄样更新', async ({ page }) => {
  const name = `返回保留尺寸 ${Date.now()}`;
  await login(page, { username: E2E_USERS.owner.username, password: E2E_PASSWORD, from: '/orders/new' });
  await openFirstOrderItemEditor(page);
  await selectExternalSalesForAdminOrder(page);
  await page.getByRole('textbox', { name: '工单名称', exact: true }).fill(name);
  await page.getByRole('textbox', { name: '收货地址', exact: true }).fill('张三 13800138000 广东省佛山市测试路一号');
  const type = (option: string) =>
    page.getByRole('group', { name: '工单类型', exact: true }).getByRole('button', { name: option, exact: true });
  const custom = page.getByRole('checkbox', { name: '改尺寸（转管理员终价）' });
  await type('专版烫金').click();
  await page.getByRole('button', { name: '红金', exact: true }).click();
  await custom.check();
  await page.getByRole('spinbutton', { name: '宽度', exact: true }).fill('88');
  await page.getByRole('spinbutton', { name: '高度', exact: true }).fill('162');
  await type('专版烫金').click();
  await expect(custom).toBeChecked();

  await type('寄样品').click();
  await page.getByLabel('收货人', { exact: true }).fill('李四');
  await page.getByLabel('手机号', { exact: true }).fill('13900139000');
  await page.getByLabel('收件省份').selectOption('浙江');
  await page.getByLabel('收货地址', { exact: true }).fill('浙江省杭州市测试路二号');
  await type('专版烫金').click();
  await expect(custom).toBeChecked();
  await expect(page.getByRole('spinbutton', { name: '宽度', exact: true })).toHaveValue('88');
  await page.getByRole('button', { name: '保存草稿', exact: true }).click();
  await expect.poll(() => withDb(async (db) => (await db.query(
    `SELECT o."receiverName", o."receiverPhone", o."receiverAddress", i."pricingRoute", i."customSizeRequested",
        i."actualWidthMm"::float8 AS width, i."actualHeightMm"::float8 AS height, i."frontFoilColors"
      FROM "Order" o JOIN "OrderItem" i ON i."orderId"=o.id WHERE o."customName"=$1`, [name])).rows)).toEqual([{
    receiverName: '李四', receiverPhone: '13900139000', receiverAddress: '浙江省杭州市测试路二号',
    pricingRoute: 'CUSTOM_SINGLE_FLAT_FOIL', customSizeRequested: true, width: 88, height: 162,
    frontFoilColors: ['亚金', '红色'],
  }]);
});

test('多规格设计款从寄样改选不提供原规格的类型时，返回后说明原因并保留各规格', async ({ page }) => {
  const name = `寄样返回保留规格 ${Date.now()}`;
  await fillLargeAndMediumDesign(page, name);
  const type = (option: string) =>
    page.getByRole('group', { name: '工单类型', exact: true }).getByRole('button', { name: option, exact: true });
  await type('寄样品').click();
  await expect(page.getByLabel('收货人', { exact: true })).toBeVisible();
  await type('彩印').click();
  await expect(type('局部烫金')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('[data-slot="order-form-editor"]').getByRole('alert'))
    .toContainText('「大号封90×165」「中号封80×115」不能改为所选工单类型');
  await type('局部烫金').click();
  await expect(page.locator('[data-slot="order-form-editor"]').getByRole('alert')).toHaveCount(0);
  await page.getByRole('button', { name: '保存草稿', exact: true }).click();
  await expect.poll(() => savedDesignItems(name)).toEqual([
    { pricingRoute: 'STOCK_BLANK', specification: '大号封90×165', width: 90, height: 165, paperType: '160g珠光艳闪', quantity: 1000 },
    { pricingRoute: 'STOCK_BLANK', specification: '中号封80×115', width: 80, height: 115, paperType: '160g珠光艳闪', quantity: 1000 },
  ]);
});

test('批量逐张保存，规格分组持久化，刷新后不会重新创建', async ({ page }) => {
  const names = [`批量规格 A ${Date.now()}`, `批量规格 B ${Date.now()}`];
  await login(page, { username: E2E_USERS.owner.username, password: E2E_PASSWORD, from: '/orders/new' });
  await openFirstOrderItemEditor(page);
  // 业主 2026-09-24：管理员建单的每张工单都必须归属一个外部销售。
  await selectExternalSalesForAdminOrder(page);
  await page.getByRole('textbox', { name: '工单名称', exact: true }).fill(names[0]);
  await page.getByRole('textbox', { name: '收货地址', exact: true }).fill('张三 13800138000 广东省佛山市测试路一号');
  await page.getByRole('group', { name: '纸张材质', exact: true }).getByRole('button', { name: '艳红珠光纸', exact: true }).click();
  await page.getByRole('button', { name: '＋ 添加规格', exact: true }).click();
  await page.getByRole('group', { name: '规格', exact: true }).getByRole('button', { name: '西封大号', exact: true }).click();
  await page.getByRole('spinbutton', { name: '数量', exact: true }).fill('100');
  // 只给第二个规格不包装：整单区里改该行，顶部类型会作用于全部规格。
  await page.getByRole('combobox', { name: '包装类型', exact: true }).nth(1).selectOption('UNPACKED');
  await page.getByRole('button', { name: '＋ 添加工单', exact: true }).click();
  await selectExternalSalesForAdminOrder(page);
  await page.getByRole('textbox', { name: '工单名称', exact: true }).fill(names[1]);
  await page.getByRole('textbox', { name: '收货地址', exact: true }).fill('李四 13800138001 广东省佛山市测试路二号');
  const orders = page.getByRole('navigation', { name: '待建工单' });
  await orders.getByRole('button', { name: '工单 1', exact: true }).click();
  await page.getByRole('button', { name: '保存草稿', exact: true }).click();
  await expect(orders.getByRole('button', { name: '工单 1 · 已完成' })).toBeVisible();
  await expect(page.getByRole('textbox', { name: '工单名称', exact: true })).toHaveValue(names[1]);
  await page.getByRole('button', { name: '保存草稿', exact: true }).click();
  await expect(page.getByRole('heading', { name: '工单已创建' })).toBeVisible();
  await page.reload();
  await expect(orders.getByRole('button', { name: '工单 1 · 已完成' })).toBeVisible();
  const db = new Client({ connectionString: process.env.DATABASE_URL });
  await db.connect();
  try {
    const rows = (await db.query(`SELECT o.id, o."customName", i."designGroupKey", i.quantity, i.specification FROM "Order" o JOIN "OrderItem" i ON i."orderId"=o.id WHERE o."customName"=ANY($1) ORDER BY o."customName", i.sequence`, [names])).rows;
    expect(new Set(rows.map((row) => row.id)).size).toBe(2);
    const first = rows.filter((row) => row.customName === names[0]);
    expect(first).toHaveLength(2);
    expect(first[0].designGroupKey).toBeTruthy();
    expect(first[0].designGroupKey).toBe(first[1].designGroupKey);
    expect(first.map((row) => row.quantity)).toEqual([1000, 100]);
    expect(first[0].specification).not.toBe(first[1].specification);
    const packaging = (await db.query('SELECT mode, "actualBagCount" FROM "OrderPackagingGroup" WHERE "orderId"=$1 ORDER BY sequence', [first[0].id])).rows;
    expect(packaging.map((group) => group.mode)).toEqual(['SINGLE_STYLE', 'UNPACKED']);
    expect(packaging[1].actualBagCount).toBe(0);
  } finally { await db.end(); }
});

test('批量寄样工单保存后继续下一张普通工单', async ({ page }) => {
  await login(page, { username: E2E_USERS.owner.username, password: E2E_PASSWORD, from: '/orders/new' });
  await openFirstOrderItemEditor(page);
  await page.getByRole('textbox', { name: '工单名称', exact: true }).fill('下一张普通工单');
  await page.getByRole('button', { name: '＋ 添加工单', exact: true }).click();
  // 业主 2026-09-24：管理员建单的每张工单都必须归属一个外部销售。
  await selectExternalSalesForAdminOrder(page);
  await page.getByRole('button', { name: '寄样品', exact: true }).click();
  await page.getByLabel('样品名称').fill(`批量样品 ${Date.now()}`);
  await page.getByLabel('收货人', { exact: true }).fill('张三');
  await page.getByLabel('手机号', { exact: true }).fill('13800138000');
  await page.getByLabel('收件省份').selectOption('广东');
  await page.getByLabel('收货地址', { exact: true }).fill('广东省佛山市测试路一号');
  await page.getByRole('checkbox', { name: '顺丰到付', exact: true }).check();
  await page.getByRole('button', { name: '核对费用', exact: true }).click();
  await page.getByRole('button', { name: '保存工单', exact: true }).click();
  await page.getByRole('button', { name: '保存并继续下一张', exact: true }).click();
  await expect(page.getByRole('textbox', { name: '工单名称', exact: true })).toHaveValue('下一张普通工单');
  await expect(page.getByRole('button', { name: '工单 2 · 已完成', exact: true })).toBeVisible();
});

// 业主 2026-09-24：管理员建单一律代外部销售，“创建并编辑收费”会同时提交，
// 与销售提交一样必须先有设计图（上传链路由 OSS 集成覆盖，这里不走真实上传）。
test('批量创建并编辑收费缺设计图时就地拦截，不创建工单且可继续其他工单', async ({ page }) => {
  await login(page, { username: E2E_USERS.owner.username, password: E2E_PASSWORD, from: '/orders/new' });
  await openFirstOrderItemEditor(page);
  await selectExternalSalesForAdminOrder(page);
  await page.getByRole('textbox', { name: '工单名称', exact: true }).fill('后续普通工单');
  await page.getByRole('button', { name: '＋ 添加工单', exact: true }).click();
  await selectExternalSalesForAdminOrder(page);
  const name = `批量编辑收费 ${Date.now()}`;
  await page.getByRole('textbox', { name: '工单名称', exact: true }).fill(name);
  await page.getByRole('textbox', { name: '收货地址', exact: true }).fill('张三 13800138000 广东省佛山市测试地址');
  await page.locator('#promisedDate').fill('2026-12-30');
  await page.getByRole('button', { name: '创建并编辑收费', exact: true }).click();
  await expect(page.getByRole('button', { name: '第 1 款：请上传设计图', exact: true })).toBeVisible();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page).toHaveURL(/\/orders\/new/);
  const db = new Client({ connectionString: process.env.DATABASE_URL });
  await db.connect();
  try {
    expect((await db.query('SELECT id FROM "Order" WHERE "customName"=$1', [name])).rows).toEqual([]);
  } finally { await db.end(); }
  await page.getByRole('navigation', { name: '待建工单' }).getByRole('button', { name: '工单 1', exact: true }).click();
  await expect(page.getByRole('textbox', { name: '工单名称', exact: true })).toHaveValue('后续普通工单');
});


for (const purpose of ['寄样品', '打样'] as const) {
  test(`${purpose}在浏览器存储失败时切换工单仍保留编辑内容`, async ({ page }) => {
    await login(page, { username: E2E_USERS.owner.username, password: E2E_PASSWORD, from: '/orders/new' });
    await openFirstOrderItemEditor(page);
    await page.getByRole('button', { name: '＋ 添加工单', exact: true }).click();
    await page.evaluate(() => {
      const get = Storage.prototype.getItem;
      const set = Storage.prototype.setItem;
      Storage.prototype.getItem = function(key) {
        if (this === sessionStorage) throw new DOMException('blocked', 'SecurityError');
        return get.call(this, key);
      };
      Storage.prototype.setItem = function(key, value) {
        if (this === sessionStorage) throw new DOMException('full', 'QuotaExceededError');
        return set.call(this, key, value);
      };
    });
    await page.getByRole('button', { name: purpose, exact: true }).click();
    await page.getByLabel('收货人', { exact: true }).fill('内存保留');
    await page.getByLabel('收货地址', { exact: true }).fill('广东省佛山市不丢失地址');
    await page.getByLabel(purpose === '打样' ? '打样要求' : '备注', { exact: true }).fill('切换后保留这段说明');
    if (purpose === '寄样品') await page.getByLabel('样品数量').fill('37');
    await page.getByRole('navigation', { name: '待建工单' }).getByRole('button', { name: '工单 1', exact: true }).click();
    await page.getByRole('navigation', { name: '待建工单' }).getByRole('button', { name: '工单 2', exact: true }).click();
    await expect(page.getByLabel('收货人', { exact: true })).toHaveValue('内存保留');
    await expect(page.getByLabel('收货地址', { exact: true })).toHaveValue('广东省佛山市不丢失地址');
    await expect(page.getByLabel(purpose === '打样' ? '打样要求' : '备注', { exact: true })).toHaveValue('切换后保留这段说明');
    if (purpose === '寄样品') await expect(page.getByLabel('样品数量')).toHaveValue('37');
  });
}

for (const changed of [false, true]) {
  test(`寄样已写入但响应丢失后${changed ? '拒绝不同内容' : '安全重试同一内容'}`, async ({ page }) => {
    await login(page, { username: E2E_USERS.owner.username, password: E2E_PASSWORD, from: '/orders/new' });
    await openFirstOrderItemEditor(page);
    // 业主 2026-09-24：管理员建单必须归属一个外部销售。
    await selectExternalSalesForAdminOrder(page);
    await page.getByRole('button', { name: '寄样品', exact: true }).click();
    const name = `响应丢失 ${changed} ${Date.now()}`;
    await page.getByLabel('样品名称').fill(name);
    await page.getByLabel('收货人', { exact: true }).fill('张三');
    await page.getByLabel('手机号', { exact: true }).fill('13800138000');
    await page.getByLabel('收件省份').selectOption('广东');
    await page.getByLabel('收货地址', { exact: true }).fill('广东省佛山市原始地址');
    await page.getByRole('checkbox', { name: '顺丰到付', exact: true }).check();
    await page.getByRole('button', { name: '核对费用', exact: true }).click();
    let dropped = false;
    await page.route('**/orders/new', async (route) => {
      if (!dropped && route.request().method() === 'POST' && route.request().postData()?.includes('clientSubmissionId')) {
        dropped = true;
        await route.fetch();
        await route.abort('failed');
      } else await route.continue();
    });
    await page.getByRole('button', { name: '保存工单', exact: true }).click();
    await expect(page.getByText(/没有收到保存结果，工单可能已经保存/)).toBeVisible();
    expect(dropped).toBe(true);
    if (changed) {
      await page.getByLabel('收货地址', { exact: true }).fill('广东省佛山市新地址');
      await page.getByRole('button', { name: '核对费用', exact: true }).click();
    }
    await page.getByRole('button', { name: '保存工单', exact: true }).click();
    if (changed) {
      await expect(page.getByText(/上次已经保存，这次修改的内容没有写入/)).toBeVisible();
      await expect(page.getByRole('link', { name: '打开工单', exact: true })).toBeVisible();
    } else await expect(page.getByRole('button', { name: '查看已保存工单', exact: true })).toBeVisible();
    const db = new Client({ connectionString: process.env.DATABASE_URL });
    await db.connect();
    try {
      const rows = (await db.query('SELECT "receiverAddress" FROM "Order" WHERE "customName"=$1', [name])).rows;
      expect(rows).toEqual([{ receiverAddress: '广东省佛山市原始地址' }]);
    } finally { await db.end(); }
  });
}

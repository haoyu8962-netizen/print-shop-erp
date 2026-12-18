import { randomUUID } from 'node:crypto';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { E2E_PASSWORD, E2E_USERS, login, withDb } from './_helpers';
import { resetPriceDrafts } from './_price-drafts';

const SHIP_URL = /\/owner\/rules\/customer-pricing\?purpose=logistics&section=ship$/;
const LEAVE = '放弃未保存修改并离开';

const priceInput = (page: Page, name: RegExp) => page.getByRole('spinbutton', { name });
const bagFee = (page: Page) => priceInput(page, /^单款入袋/);
const saveButton = (page: Page) => page.getByRole('button', { name: '保存调价草稿', exact: true });
const leaveDialog = (page: Page) => page.getByRole('alertdialog', { name: LEAVE });

/** 页面可交互之前填写的内容不会启用保存按钮，清空后重新填写。 */
async function fillWhenReady(page: Page, input: Locator, value: string) {
  await expect(async () => {
    await input.fill('');
    await input.fill(value);
    await expect(saveButton(page)).toBeEnabled({ timeout: 1_000 });
  }).toPass();
}

/** 从规则目录点进「包装与快递」，后退时仍在同一文档内。 */
async function openShipSection(page: Page) {
  await login(page, { from: '/owner/rules', username: E2E_USERS.owner!.username, password: E2E_PASSWORD });
  await page.goto('/owner/rules');
  await page.getByRole('main').getByRole('link', { name: /包装与快递/ }).first().click();
  await expect(page).toHaveURL(SHIP_URL);
  await expect(bagFee(page)).toBeVisible();
  await page.evaluate(() => { (window as unknown as { sameDocument: boolean }).sameDocument = true; });
}

async function expectSameDocument(page: Page) {
  expect(await page.evaluate(() => (window as unknown as { sameDocument?: boolean }).sameDocument)).toBe(true);
}

test.describe('调价分区未保存的输入', () => {
  let errors: string[];
  let drafts: Awaited<ReturnType<typeof resetPriceDrafts>>;

  test.beforeEach(async ({ page }) => {
    test.setTimeout(180_000);
    errors = [];
    page.on('pageerror', (error) => errors.push(error.message));
    drafts = await resetPriceDrafts(true);
  });
  test.afterEach(async () => {
    await resetPriceDrafts(false);
    expect(errors).toEqual([]);
  });

  test('浏览器后退和前进都先确认，继续编辑保留金额，放弃后才离开', async ({ page }) => {
    await openShipSection(page);
    const stored = await bagFee(page).inputValue();

    await bagFee(page).fill('0.35');
    await expect(saveButton(page)).toBeEnabled();
    for (const action of ['后退', '再次后退']) {
      await test.step(action, async () => {
        await page.evaluate(() => window.history.back());
        await expect(leaveDialog(page)).toBeVisible();
        await expect(page).toHaveURL(SHIP_URL);
        await leaveDialog(page).getByRole('button', { name: '继续编辑', exact: true }).click();
        await expect(leaveDialog(page)).toBeHidden();
        await expect(page).toHaveURL(SHIP_URL);
        await expect(bagFee(page)).toHaveValue('0.35');
        await expect(saveButton(page)).toBeEnabled();
      });
    }

    await page.evaluate(() => window.history.back());
    await leaveDialog(page).getByRole('button', { name: '放弃修改并离开', exact: true }).click();
    await expect(page).toHaveURL(/\/owner\/rules$/);
    await expect(page.getByRole('main').getByRole('link', { name: /包装与快递/ }).first()).toBeVisible();

    await page.evaluate(() => window.history.forward());
    await expect(page).toHaveURL(SHIP_URL);
    await expect(bagFee(page)).toHaveValue(stored);
    await expect(leaveDialog(page)).toHaveCount(0);

    await page.getByRole('link', { name: '进入价格版本发布', exact: true }).click();
    await expect(page).toHaveURL(/\/owner\/rules\/price-versions$/);
    await page.evaluate(() => window.history.back());
    await expect(page).toHaveURL(SHIP_URL);
    await bagFee(page).fill('0.36');
    await expect(saveButton(page)).toBeEnabled();
    await page.evaluate(() => window.history.forward());
    await expect(leaveDialog(page)).toBeVisible();
    await leaveDialog(page).getByRole('button', { name: '继续编辑', exact: true }).click();
    await expect(page).toHaveURL(SHIP_URL);
    await expect(bagFee(page)).toHaveValue('0.36');

    await saveButton(page).click();
    await expect(page.getByText('调价草稿已保存。', { exact: true })).toBeVisible();
    await expect(bagFee(page)).toHaveValue('0.36');
    await page.evaluate(() => window.history.back());
    await expect(page).not.toHaveURL(SHIP_URL);
    await expect(leaveDialog(page)).toHaveCount(0);
    await expectSameDocument(page);
  });

  test('保存被拒后保留已填的全部价格，改正后按保存结果显示', async ({ page }) => {
    await login(page, { from: '/owner/rules', username: E2E_USERS.owner!.username, password: E2E_PASSWORD });
    const negative = page.getByRole('alert').filter({ hasText: /非负/ });
    for (const { section, first, second } of [
      { section: 'tiers', first: /中号组单价/, second: /大号组单价/ },
      { section: 'blank', first: /中号封单价/, second: /大号封单价/ },
    ]) {
      await test.step(section, async () => {
        const url = `/owner/rules/customer-pricing?section=${section}`;
        await page.goto(url);
        const valid = priceInput(page, first).first();
        const invalid = priceInput(page, second).first();
        await fillWhenReady(page, valid, '0.3301');
        await invalid.fill('-1');
        await saveButton(page).click();
        await expect(negative).toBeVisible();
        await expect(valid).toHaveValue('0.3301');
        await expect(invalid).toHaveValue('-1');
        await expect(saveButton(page)).toBeEnabled();

        await invalid.fill('0.4802');
        await saveButton(page).click();
        await expect(page.getByText('调价草稿已保存。', { exact: true })).toBeVisible();
        await expect(negative).toHaveCount(0);
        await expect(valid).toHaveValue('0.3301');
        await expect(invalid).toHaveValue('0.4802');
        await expect(saveButton(page)).toBeDisabled();

        // 同一页已有一次成功保存时，再次被拒仍要保留。
        await valid.fill('0.3402');
        await invalid.fill('-2');
        await saveButton(page).click();
        await expect(negative).toBeVisible();
        await expect(valid).toHaveValue('0.3402');
        await expect(invalid).toHaveValue('-2');
        await page.goto(url);
        await expect(valid).toHaveValue('0.3301');
        await expect(invalid).toHaveValue('0.4802');
      });
    }
  });

  test('可定价纸张超过 200 种时，填一格和清空一格都能保存，其余单价不变', async ({ page }) => {
    const marker = `E2E${randomUUID().slice(0, 6)}`;
    const paperName = `${marker}甲001`;
    await withDb((client) => client.query(
      `INSERT INTO "Material" (id, code, name, category, specification, unit, "updatedAt")
       SELECT $1 || '-' || n, $1 || '-' || n, '160g' || $1 || '甲' || lpad(n::text, 3, '0'), 'PAPER', '160g', '张',
         now() AT TIME ZONE 'UTC' FROM generate_series(1, 201) n`, [marker]));
    const storedRules = () => withDb(async (client) => (await client.query<{ name: string; amount: string; updatedAt: string }>(
      `SELECT name, trim_scale(amount)::text AS amount, "updatedAt"::text FROM "CustomerPriceRule"
       WHERE "priceBookId" = $1 AND "exclusiveGroup" = 'STOCK_BASE' ORDER BY name`, [drafts.PROCESSING])).rows);
    const before = await storedRules();
    const others = async () => (await storedRules()).filter(({ name }) => !name.includes(marker));
    const added = async () => (await storedRules()).filter(({ name }) => name.includes(marker))
      .map(({ name, amount }) => ({ name, amount }));
    try {
      await login(page, { from: '/owner/rules', username: E2E_USERS.owner!.username, password: E2E_PASSWORD });
      await page.goto('/owner/rules/customer-pricing?section=blank');
      const price = priceInput(page, new RegExp(`^${paperName}.*中号封单价`));
      await expect(price).toHaveCount(1);
      expect(await page.locator('main input[type="number"]:enabled').count()).toBeGreaterThan(1_200);

      const save = async () => {
        const submitted = page.waitForResponse((response) => response.request().method() === 'POST');
        await saveButton(page).click();
        await submitted;
        // 保存被拒时按钮仍可点击；开发模式重新显示一千多个输入框较慢。
        await expect(saveButton(page)).toBeDisabled({ timeout: 30_000 });
        await expect(page.getByText('调价草稿已保存。', { exact: true })).toBeVisible();
      };
      await fillWhenReady(page, price, '0.1234');
      await save();
      await expect(price).toHaveValue('0.1234');
      expect(await added()).toEqual([{ name: `160g${paperName} 中号封空白封单价`, amount: '0.1234' }]);
      expect(await others()).toEqual(before);

      await price.fill('');
      await expect(saveButton(page)).toBeEnabled();
      await save();
      await expect(price).toHaveValue('');
      expect(await added()).toEqual([{ name: `160g${paperName} 中号封空白封单价`, amount: '0' }]);
      expect(await others()).toEqual(before);
    } finally {
      await withDb((client) => client.query('DELETE FROM "Material" WHERE code LIKE $1', [`${marker}-%`]));
    }
  });

  test('保存期间不能继续改价，保存后再改的价格仍提醒未保存', async ({ page }) => {
    await openShipSection(page);
    const mixedFee = priceInput(page, /^混装/);
    await fillWhenReady(page, bagFee(page), '0.35');
    await mixedFee.fill('0.21');

    let release = () => {};
    const held = new Promise<void>((resolve) => { release = resolve; });
    await page.route(SHIP_URL, async (route) => {
      if (route.request().method() === 'POST') await held;
      await route.continue();
    });
    await saveButton(page).click();
    await expect(page.getByRole('button', { name: '正在保存…', exact: true })).toBeDisabled();
    await expect(mixedFee).toBeDisabled();
    await expect(bagFee(page)).toBeDisabled();
    release();
    await expect(page.getByText('调价草稿已保存。', { exact: true })).toBeVisible();
    await page.unrouteAll({ behavior: 'wait' });
    await expect(bagFee(page)).toHaveValue('0.35');
    await expect(mixedFee).toHaveValue('0.21');

    await mixedFee.fill('0.22');
    await expect(saveButton(page)).toBeEnabled();
    await page.evaluate(() => window.history.back());
    await expect(leaveDialog(page)).toBeVisible();
    await leaveDialog(page).getByRole('button', { name: '继续编辑', exact: true }).click();
    await saveButton(page).click();
    await expect(saveButton(page)).toBeDisabled();
    await expect(page.getByText('调价草稿已保存。', { exact: true })).toBeVisible();
    await page.reload();
    await expect(bagFee(page)).toHaveValue('0.35');
    await expect(mixedFee).toHaveValue('0.22');
  });

  test('发布被拒后保留预约时间、说明和确认，草稿不变', async ({ page }) => {
    await login(page, { from: '/owner/rules', username: E2E_USERS.owner!.username, password: E2E_PASSWORD });
    await page.goto('/owner/rules/customer-pricing?section=ship&purpose=logistics');
    await fillWhenReady(page, bagFee(page), '0.35');
    await saveButton(page).click();
    await expect(page.getByText('调价草稿已保存。', { exact: true })).toBeVisible();
    const draft = () => withDb(async (client) => (await client.query<{ isActive: boolean; updatedAt: string }>(
      `SELECT "isActive", "updatedAt"::text FROM "CustomerPriceBook" WHERE id = $1`, [drafts.PROCESSING])).rows[0]);
    const before = await draft();

    await page.goto(`/owner/rules/price-versions?draft=${drafts.PROCESSING}`);
    const form = page.getByRole('form', { name: '发布价目草稿' });
    const confirmation = form.getByRole('checkbox', { name: /^我已逐条核对高风险变更/ });
    const effectiveFrom = form.getByLabel('预约生效时间（上海时间）');
    const note = form.getByLabel('补充发布说明（可选）');
    await confirmation.check();
    await form.getByText('预约生效或补充发布说明（可选）', { exact: true }).click();
    await effectiveFrom.fill('2025-10-01T11:20');
    await note.fill('一月初起新的入袋价格');
    await form.getByRole('button', { name: '确认预约发布', exact: true }).click();
    await expect(form.getByRole('alert').filter({ hasText: '价目版本不能追溯生效' }).first()).toBeVisible();
    await expect(note).toHaveValue('一月初起新的入袋价格');
    await expect(effectiveFrom).toHaveValue('2025-10-01T11:20');
    await expect(confirmation).toBeChecked();
    expect(await draft()).toEqual(before);
  });

  test('新增纸张和发起调价被拒后保留已填内容', async ({ page }) => {
    await login(page, { from: '/owner/rules', username: E2E_USERS.owner!.username, password: E2E_PASSWORD });
    await page.goto('/owner/rules/customer-pricing/blank/new');
    const name = page.getByLabel('纸张名称', { exact: true });
    // 页面可交互之前选择的方式不会切换表单，重复点击直到出现名称输入框。
    await expect(async () => {
      await page.getByRole('radio', { name: '新建纸张', exact: true }).check();
      await expect(name).toBeVisible({ timeout: 1_000 });
    }).toPass();
    await name.fill('验收/纸');
    await page.getByLabel('克重（g）', { exact: true }).fill('180');
    await page.getByRole('spinbutton', { name: '大号封单价', exact: true }).fill('0.1452');
    await page.getByRole('button', { name: '保存纸张与规格价格', exact: true }).click();
    await expect(page.getByText('纸张名称不能包含控制字符或多个纸张', { exact: true })).toBeVisible();
    await expect(page.getByRole('radio', { name: '新建纸张', exact: true })).toBeChecked();
    await expect(name).toHaveValue('验收/纸');
    await expect(page.getByLabel('克重（g）', { exact: true })).toHaveValue('180');
    await expect(page.getByRole('spinbutton', { name: '大号封单价', exact: true })).toHaveValue('0.1452');

    await resetPriceDrafts(false);
    await page.goto('/owner/rules/customer-pricing?section=blank&start=1&purpose=processing');
    const reason = page.getByLabel(/^调价原因/);
    await expect(reason).toBeVisible();
    await resetPriceDrafts(true);
    await reason.fill('一月原材料调价');
    await page.getByRole('button', { name: '开始调价', exact: true }).click();
    await expect(page.getByText('该用途已有草稿版本，请先编辑或发布现有草稿', { exact: true })).toBeVisible();
    await expect(reason).toHaveValue('一月原材料调价');
  });
});

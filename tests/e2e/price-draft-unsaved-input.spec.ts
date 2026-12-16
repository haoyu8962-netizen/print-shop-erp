import { expect, test, type Page } from '@playwright/test';
import { E2E_PASSWORD, E2E_USERS, login } from './_helpers';
import { resetPriceDrafts } from './_price-drafts';

const SHIP_URL = /\/owner\/rules\/customer-pricing\?purpose=logistics&section=ship$/;
const LEAVE = '放弃未保存修改并离开';

const priceInput = (page: Page, name: RegExp) => page.getByRole('spinbutton', { name });
const bagFee = (page: Page) => priceInput(page, /^单款入袋/);
const saveButton = (page: Page) => page.getByRole('button', { name: '保存调价草稿', exact: true });
const leaveDialog = (page: Page) => page.getByRole('alertdialog', { name: LEAVE });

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

  test.beforeEach(async ({ page }) => {
    test.setTimeout(180_000);
    errors = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await resetPriceDrafts(true);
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
});

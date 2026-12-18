import { randomUUID } from 'node:crypto';
import AxeBuilder from '@axe-core/playwright';
import { expect, test } from '@playwright/test';
import { addDesignToOrder, createStandardDraftFromPage } from './_order-draft';
import { E2E_PASSWORD, E2E_USERS, login, submitDraftOrderAndWait, withDb } from './_helpers';

const facts = (id: string) => withDb(async db => (await db.query<{ status: string | null; bags: number; units: number }>(
  `SELECT (SELECT status::text FROM "OrderChangeRequest" WHERE "orderId"=$1) AS status, g."actualBagCount" AS bags, l."unitsPerBag" AS units
   FROM "OrderPackagingGroup" g JOIN "OrderPackagingGroupLine" l ON l."packagingGroupId"=g.id WHERE g."orderId"=$1`, [id])).rows[0]!);

test('销售只改每袋数量，管理员在待办、审批、确认和变更历史中都能看到前后数量与袋数', async ({ page, browser }) => {
  test.setTimeout(240_000);
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await login(page, { username: E2E_USERS.sales.username, password: E2E_PASSWORD, from: '/orders/new' });
  const name = `包装变更 ${randomUUID().slice(0, 8)}`;
  const id = await createStandardDraftFromPage(page, name, 1000);
  await addDesignToOrder(id);
  await page.goto(`/orders/${id}`);
  await submitDraftOrderAndWait(page);
  expect(await facts(id)).toEqual({ status: null, bags: 100, units: 10 });

  // 只改变锚点不会重新打开页面，提交后的刷新可能清空刚填写的申请。
  await page.reload();
  const section = page.locator('#change-request');
  await section.getByRole('checkbox', { name: /^选择款式 1：/ }).check();
  await section.getByLabel('每袋数量', { exact: true }).fill('5');
  await section.getByLabel('修改原因', { exact: true }).fill('客户改为每袋 5 个');
  await section.getByRole('button', { name: /^提交修改申请/ }).click();
  await expect(page.getByRole('button', { name: '撤回申请', exact: true })).toBeVisible();

  const context = await browser.newContext({ baseURL: test.info().project.use.baseURL });
  try {
    const admin = await context.newPage();
    admin.on('pageerror', error => errors.push(error.message));
    await login(admin, { username: E2E_USERS.owner.username, password: E2E_PASSWORD, from: '/owner/order-changes' });
    // 待审核申请按提交时间排列，超出范围的页码会显示最后一页。
    await admin.goto('/owner/order-changes?page=9999');
    await expect(admin.getByText(`修改「${name}」数量 1000、每袋数量 10 个 → 5 个；袋数 100 袋 → 200 袋`).filter({ visible: true })).toHaveCount(1);

    await admin.goto(`/orders/${id}`);
    const summary = admin.locator('[data-slot="order-change-summary"]');
    await expect(summary).toContainText('每袋数量 10 个 → 5 个');
    await expect(summary).not.toContainText('1,000 → 1,000');
    await expect(admin.locator('[data-slot="order-change-amounts"]')).toContainText('100 袋 → 200 袋');
    const approve = admin.getByRole('button', { name: '批准变更', exact: true });
    for (const [width, height, colorScheme] of [[375, 667, 'light'], [375, 667, 'dark'], [1280, 800, 'dark'], [1280, 800, 'light']] as const) {
      await admin.setViewportSize({ width, height });
      await admin.emulateMedia({ colorScheme, reducedMotion: 'reduce' });
      await admin.evaluate(theme => {
        localStorage.setItem('erp-theme', theme);
        document.documentElement.classList.toggle('dark', theme === 'dark');
        document.documentElement.dataset.theme = theme;
        document.documentElement.style.colorScheme = theme;
      }, colorScheme);
      await approve.click();
      const dialog = admin.getByRole('alertdialog');
      for (const text of ['每袋数量', '10 个', '5 个', '袋数', '100 袋', '200 袋']) await expect(dialog).toContainText(text);
      await expect.poll(() => admin.evaluate(() => document.getAnimations().filter(animation => animation.playState === 'running' || animation.pending).length)).toBe(0);
      expect(await dialog.evaluate(element => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(1);
      expect((await new AxeBuilder({ page: admin }).include('[role="alertdialog"]').withTags(['wcag2a', 'wcag2aa']).analyze()).violations).toEqual([]);
      await admin.screenshot({ path: test.info().outputPath(`packaging-change-${width}-${colorScheme}.png`) });
      await admin.keyboard.press('Escape');
      await expect(dialog).toHaveCount(0);
    }
    await approve.click();
    await admin.getByRole('alertdialog').getByRole('button', { name: '批准', exact: true }).click();
    await expect.poll(() => facts(id)).toEqual({ status: 'APPROVED', bags: 200, units: 5 });
    await expect(approve).toHaveCount(0);
    await expect(admin.getByText('修改申请已批准。', { exact: true })).toBeVisible();

    await admin.goto(`/orders/${id}`);
    const history = admin.locator('[data-slot="order-change-field-diff"]');
    await history.first().waitFor({ state: 'attached' });
    for (const text of ['每袋数量', '10 个', '5 个', '袋数', '100 袋', '200 袋']) await expect(history).toContainText(text);
    await expect(admin.getByText('申请中没有可识别的逐字段差异')).toHaveCount(0);
  } finally { await context.close(); }
  expect(errors).toEqual([]);
});

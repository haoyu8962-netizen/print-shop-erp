import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { addDesignToOrder, createStandardDraftFromPage } from './_order-draft';
import { E2E_PASSWORD, E2E_USERS, login, submitDraftOrderAndWait, withDb } from './_helpers';
import { expectReadableAcrossThemes } from './_viewport-themes';

const snapshotFacts = (id: string) => withDb(async db => (await db.query<{ item: string; lines: number; packaging: string; line: string | null }>(
  `SELECT (SELECT i."pricingSnapshot"->'actual'->>'subtotal' FROM "OrderItem" i WHERE i."orderId"=$1) AS item,
     (SELECT jsonb_array_length(i."pricingSnapshot"->'lines') FROM "OrderItem" i WHERE i."orderId"=$1) AS lines,
     (SELECT p."pricingSnapshot"->'actual'->>'subtotal' FROM "OrderPackagingGroup" p WHERE p."orderId"=$1) AS packaging,
     (SELECT p."pricingSnapshot"->'line'->>'label' FROM "OrderPackagingGroup" p WHERE p."orderId"=$1) AS line`, [id])).rows[0]!);

test('自动报价工单详情列出款式加工分项和包装分项', async ({ page, browser }) => {
  test.setTimeout(240_000);
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await login(page, { username: E2E_USERS.sales.username, password: E2E_PASSWORD, from: '/orders/new' });
  const id = await createStandardDraftFromPage(page, `报价分项 ${randomUUID().slice(0, 8)}`, 1000);
  await addDesignToOrder(id);
  await page.goto(`/orders/${id}`);
  await submitDraftOrderAndWait(page);
  // 新版快照：款式两行加工明细，包装组一行入袋明细。
  expect(await snapshotFacts(id)).toEqual({ item: '170.00', lines: 2, packaging: '10.00', line: '常规入袋' });

  const context = await browser.newContext({ baseURL: test.info().project.use.baseURL });
  try {
    const admin = await context.newPage();
    admin.on('pageerror', error => errors.push(error.message));
    await login(admin, { username: E2E_USERS.owner.username, password: E2E_PASSWORD, from: `/orders/${id}` });

    // 款式资料与分货包装默认收起，展开后查看明细。
    for (const selector of ['[id^="detail-design-item-"]', '#detail-packaging']) {
      const disclosure = admin.locator(selector).first();
      if (await disclosure.getAttribute('open') === null) await disclosure.locator(':scope > summary').click();
      await expect(disclosure).toHaveAttribute('open', '');
    }
    const item = admin.getByRole('region', { name: '收费项目明细', exact: true });
    await expect(item.getByRole('heading', { name: '收费项目明细（2）', exact: true })).toBeVisible();
    const itemRows = item.getByRole('list', { name: '收费项目明细项目', exact: true }).getByRole('listitem');
    await expect(itemRows).toHaveCount(2);
    await expect(itemRows.nth(0)).toContainText('空白封');
    await expect(itemRows.nth(0)).toContainText('¥ 130.00');
    await expect(itemRows.nth(0)).toContainText('× 1000个');
    await expect(itemRows.nth(1)).toContainText('机烫费');
    await expect(itemRows.nth(1)).toContainText('¥ 40.00');
    await expect(item).toContainText('自动计价小计');

    const packaging = admin.getByRole('region', { name: '入袋计价明细', exact: true });
    const packagingRows = packaging.getByRole('list', { name: '入袋计价明细项目', exact: true }).getByRole('listitem');
    await expect(packagingRows).toHaveCount(1);
    await expect(packagingRows.first()).toContainText('常规入袋');
    await expect(packagingRows.first()).toContainText('¥ 10.00');
    await expect(packagingRows.first()).toContainText('× 100袋');

    await item.scrollIntoViewIfNeeded();
    await expectReadableAcrossThemes(admin, 'section[aria-label="收费项目明细"]', 'item-breakdown');
    await expectReadableAcrossThemes(admin, 'section[aria-label="入袋计价明细"]', 'packaging-breakdown');
  } finally { await context.close(); }
  expect(errors).toEqual([]);
});

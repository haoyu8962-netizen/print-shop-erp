import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import {
  E2E_PASSWORD,
  E2E_USERS,
  login,
  selectExternalSalesForAdminOrder,
  withDb,
} from './_helpers';

for (const [outcome, title] of [
  ['continue', '旧报价返回'],
  ['abort', '旧报价请求失败'],
] as const) {
  test(`报价期间清空数量，${title}后填回原数量会重新报价并可保存`, async ({ page }) => {
    test.setTimeout(120_000);
    const name = `报价恢复 ${randomUUID()}`;
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await login(page, { username: E2E_USERS.owner.username, password: E2E_PASSWORD, from: '/orders/new' });
    await selectExternalSalesForAdminOrder(page);
    await page.getByRole('textbox', { name: '工单名称', exact: true }).fill(name);
    await page.getByRole('textbox', { name: '收货地址', exact: true })
      .fill('张先生 13800138000 广东省佛山市南海区测试路1号');
    for (const [group, label] of [['纸张材质', '红卡纸'], ['克重', '180g'], ['规格', '中号封']]) {
      await page.getByRole('group', { name: group, exact: true }).getByRole('button', { name: label, exact: true }).click();
    }
    const quantity = page.getByRole('spinbutton', { name: '数量', exact: true });
    const processing = page.getByRole('group', { name: '款式加工费', exact: true });
    const save = page.getByRole('button', { name: '保存草稿', exact: true });
    await quantity.fill('2000');
    await expect(processing).toContainText('自动报价 ¥ 350.00', { timeout: 30_000 });
    await expect(save).toBeEnabled();

    let requests = 0;
    let release = () => {};
    const held = new Promise<void>((resolve) => { release = resolve; });
    await page.route('**/orders/new', async (route) => {
      const request = route.request();
      if (request.method() === 'POST' && request.postData()?.includes('factsKey')) {
        requests += 1;
        if (requests === 1) {
          await held;
          if (outcome === 'abort') return route.abort();
        }
      }
      await route.continue();
    });
    await quantity.fill('1000');
    await expect.poll(() => requests).toBe(1);
    await quantity.fill('');
    const editFees = page.getByRole('button', { name: '创建并编辑收费', exact: true });
    await expect(editFees).toBeDisabled();
    release();
    // 旧请求处理完后按钮恢复可用，此时数量仍为空。
    await expect(editFees).toBeEnabled({ timeout: 30_000 });
    await expect(quantity).toHaveValue('');

    await quantity.fill('1000');
    await expect(processing).toContainText('自动报价 ¥ 175.00', { timeout: 30_000 });
    expect(requests).toBe(2);
    await expect(save).toBeEnabled();
    await save.click();
    await page.waitForURL(/\/orders\/(?!new\b)[a-z0-9]+$/, { timeout: 45_000 });
    expect(await withDb(async (db) => (await db.query(
      `SELECT i.quantity,i."paperType",o.status FROM "OrderItem" i JOIN "Order" o ON o.id=i."orderId" WHERE o."customName"=$1`,
      [name],
    )).rows)).toEqual([{ quantity: 1000, paperType: '180g红卡', status: 'DRAFT' }]);
    expect(errors).toEqual([]);
  });
}

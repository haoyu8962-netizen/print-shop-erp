import { expect, test, type Page } from '@playwright/test';
import { E2E_PASSWORD, E2E_USERS, login, withDb } from './_helpers';
import { saveSampleDraftFromPage } from './_order-draft';

const addressFacts = (id: string) => withDb(async db => (await db.query<{ order: string; shipments: { address: string; province: string | null }[] }>(
  `SELECT o."receiverAddress" AS order,
     (SELECT json_agg(json_build_object('address', s."receiverAddress", 'province', s."destinationProvince") ORDER BY s.sequence) FROM "OrderShipment" s WHERE s."orderId"=o.id) AS shipments
   FROM "Order" o WHERE o.id=$1`, [id])).rows[0]!);

/** 等待地址输入由脚本接管；脚本就绪前填写的处理不在本用例范围。 */
async function waitForAddressReady(page: Page) {
  await expect.poll(() => page.getByRole('textbox', { name: '收货地址', exact: true }).evaluate(
    (input) => Object.keys(input).some((key) => key.startsWith('__reactProps$')),
  ), { timeout: 30_000 }).toBe(true);
}

/** 外部销售保存不选收件省份的打样草稿。 */
async function saveProofDraftWithoutProvince(page: Page, address: string): Promise<string> {
  await page.getByRole('button', { name: '打样', exact: true }).click();
  await page.getByRole('spinbutton', { name: '数量', exact: true }).fill('1000');
  await page.getByLabel('收货人', { exact: true }).fill('打样改址');
  await page.getByLabel('手机号', { exact: true }).fill('13800000000');
  await page.getByLabel('收货地址', { exact: true }).fill(address);
  await page.getByRole('button', { name: '核对费用', exact: true }).click();
  const save = page.getByRole('button', { name: '保存工单', exact: true });
  await expect(save).toBeEnabled({ timeout: 30_000 });
  await save.click();
  await page.getByRole('button', { name: '查看已保存工单', exact: true }).click();
  await page.waitForURL(/\/orders\/(?!new$)[a-z0-9]+$/);
  return page.url().split('/').pop()!;
}

test('未选省份的打样草稿可以直接更正门牌号', async ({ page }) => {
  test.setTimeout(180_000);
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await login(page, { username: E2E_USERS.sales.username, password: E2E_PASSWORD, from: '/orders/new' });
  const before = `打样改址测试路八号 ${Date.now()}`;
  const id = await saveProofDraftWithoutProvince(page, before);
  expect(await addressFacts(id)).toEqual({ order: before, shipments: [{ address: before, province: null }] });

  await page.goto(`/orders/${id}/edit`);
  const after = before.replace('八号', '九号');
  const address = page.getByRole('textbox', { name: '收货地址', exact: true });
  await waitForAddressReady(page);
  await address.fill(after);
  await expect(page.getByText(/配送省份仍为/)).toHaveCount(0);
  await expect(page.locator('[aria-label="配送信息"]')).toContainText('计费省份：不另计运费');
  await page.getByRole('button', { name: '保存', exact: true }).click();
  await expect.poll(() => addressFacts(id), { timeout: 20_000 }).toEqual({ order: after, shipments: [{ address: after, province: null }] });
  await expect(page.getByText('请先核对配送省份', { exact: false })).toHaveCount(0);
  expect(errors).toEqual([]);
});

test('另计运费的寄样草稿改地址仍须确认省份未变', async ({ page }) => {
  test.setTimeout(180_000);
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await login(page, { username: E2E_USERS.sales.username, password: E2E_PASSWORD, from: '/orders/new' });
  const id = await saveSampleDraftFromPage(page, '寄样品', `寄样改址 ${Date.now()}`);
  const before = await addressFacts(id);
  expect(before.shipments).toEqual([{ address: '广东省佛山市测试路1号', province: '广东' }]);

  await page.goto(`/orders/${id}/edit`);
  const after = '广东省佛山市测试路2号';
  await waitForAddressReady(page);
  await page.getByRole('textbox', { name: '收货地址', exact: true }).fill(after);
  const same = page.getByRole('checkbox', { name: /配送省份仍为广东/ });
  await expect(same).toBeVisible();
  await page.getByRole('button', { name: '保存', exact: true }).click();
  await expect(page.getByText(/地址已修改，请先核对配送省份和物流费用/)).toBeVisible({ timeout: 20_000 });
  expect(await addressFacts(id)).toEqual(before);

  await same.check();
  await page.getByRole('button', { name: '保存', exact: true }).click();
  await expect.poll(() => addressFacts(id), { timeout: 20_000 }).toEqual({ order: after, shipments: [{ address: after, province: '广东' }] });
  expect(errors).toEqual([]);
});

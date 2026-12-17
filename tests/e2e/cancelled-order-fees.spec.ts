import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { addDesignToOrder, createStandardDraftFromPage } from './_order-draft';
import { expectReadableAcrossThemes } from './_viewport-themes';
import { E2E_PASSWORD, E2E_USERS, login, submitDraftOrderAndWait, withDb } from './_helpers';

const orderFees = (id: string) => withDb(async db => (await db.query<{ status: string; confirmedFee: string; settledFee: string | null }>(
  'SELECT status::text, "confirmedFee"::text, "settledFee"::text FROM "Order" WHERE id=$1', [id])).rows[0]!);

test('未生产的工单取消并按 0 元结算后，销售详情和预览只列取消结算金额，原报价标为历史金额', async ({ page, browser }) => {
  test.setTimeout(240_000);
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await login(page, { username: E2E_USERS.sales.username, password: E2E_PASSWORD, from: '/orders/new' });
  const name = `取消费用 ${randomUUID().slice(0, 8)}`;
  const id = await createStandardDraftFromPage(page, name, 1000);
  await addDesignToOrder(id);
  await page.goto(`/orders/${id}`);
  await submitDraftOrderAndWait(page);
  await page.reload();
  const { confirmedFee } = await orderFees(id);
  const requests = page.locator('#change-request');
  await requests.getByLabel('取消原因', { exact: true }).fill('客户不再需要');
  await requests.getByRole('button', { name: '提交取消申请', exact: true }).click();
  await expect(page.getByRole('button', { name: '撤回申请', exact: true })).toBeVisible();

  const context = await browser.newContext({ baseURL: test.info().project.use.baseURL });
  try {
    const admin = await context.newPage();
    admin.on('pageerror', error => errors.push(error.message));
    await login(admin, { username: E2E_USERS.owner.username, password: E2E_PASSWORD, from: `/orders/${id}` });
    const panel = admin.locator('[data-slot="admin-order-decision-panel"]');
    await panel.getByRole('button', { name: '批准取消', exact: true }).click();
    await panel.getByRole('spinbutton', { name: '已产数量', exact: true }).fill('0');
    await panel.getByRole('button', { name: '计算参考价', exact: true }).click();
    const submit = panel.getByRole('button', { name: '确认取消并结算工单', exact: true });
    await expect(submit).toBeEnabled();
    await submit.click();
    await admin.getByRole('alertdialog').getByRole('button', { name: '确认取消并结算工单', exact: true }).click();
    await expect.poll(() => orderFees(id)).toEqual({ status: 'CANCELLED', confirmedFee, settledFee: '0.00' });
  } finally { await context.close(); }

  await page.goto(`/orders/${id}`);
  const fees = page.locator('section').filter({ has: page.getByRole('heading', { name: '费用', exact: true, level: 2 }) });
  const expectSettledFees = async (scope: typeof fees) => {
    await expect(scope.getByText('取消结算金额', { exact: true })).toBeVisible();
    await expect(scope.locator('strong')).toHaveText('¥ 0.00');
    const original = scope.getByRole('region', { name: '取消前报价', exact: true });
    await expect(original).toContainText(`¥ ${confirmedFee}`);
    await expect(original).toContainText('历史金额，不计入应付。');
    await expect(original).toContainText('款式加工费');
    // 原报价的分项只出现在历史金额里。
    await expect(scope.getByText('款式加工费', { exact: true })).toHaveCount(1);
  };
  await expectSettledFees(fees);
  await expectReadableAcrossThemes(page, 'section:has([aria-label="取消前报价"])', '取消结算费用');

  await page.goto('/orders');
  await page.getByRole('button', { name, exact: true }).filter({ visible: true }).click();
  const drawer = page.getByRole('dialog');
  await expect(drawer).toContainText(name);
  await expectSettledFees(drawer);
  await expectReadableAcrossThemes(page, '[role="dialog"]', '取消结算预览');
  expect(errors).toEqual([]);
});

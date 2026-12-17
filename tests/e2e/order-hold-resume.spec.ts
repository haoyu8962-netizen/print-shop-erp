import { expect, test, type Page } from '@playwright/test';
import { E2E_PASSWORD, E2E_USERS, login } from './_helpers';
import { assertSupplyChainIsolation, seedOutsourcePrerequisites, withSupplyChainDb } from './_supply-chain-fixtures';

const panel = (page: Page) => page.getByRole('region', { name: '待你处理' });

async function readHoldState(orderId: string) {
  return withSupplyChainDb(async (db) => ({
    status: (await db.query<{ status: string }>('SELECT status::text FROM "Order" WHERE id=$1', [orderId])).rows[0]!.status,
    decisions: (await db.query<{ action: string; reasonNote: string | null }>(
      'SELECT action::text,"reasonNote" FROM "OrderWorkflowDecision" WHERE "orderId"=$1 ORDER BY "createdAt",id', [orderId],
    )).rows.map((row) => `${row.action}:${row.reasonNote}`),
  }));
}

async function holdOrder(page: Page, reason: string, note: string) {
  await panel(page).getByRole('button', { name: /^暂停/ }).click();
  await panel(page).getByLabel('原因', { exact: true }).selectOption({ label: reason });
  await panel(page).getByRole('textbox', { name: '裁决说明' }).fill(note);
  await panel(page).getByRole('button', { name: '确认暂停工单', exact: true }).click();
  await page.getByRole('alertdialog').getByRole('button', { name: '确认暂停工单', exact: true }).click();
  await expect(panel(page).getByRole('button', { name: '恢复生产', exact: true })).toBeVisible({ timeout: 30_000 });
}

async function openResumeConfirmation(page: Page, note: string) {
  await panel(page).getByRole('button', { name: '恢复生产', exact: true }).click();
  await panel(page).getByRole('textbox', { name: '裁决说明' }).fill(note);
  await panel(page).getByRole('button', { name: '确认恢复生产', exact: true }).click();
  await expect(page.getByRole('alertdialog')).toContainText(note);
}

async function confirmResume(page: Page) {
  await page.getByRole('alertdialog').getByRole('button', { name: '确认恢复生产', exact: true }).click();
}

test.beforeAll(() => assertSupplyChainIsolation());

test('暂停、恢复和结算后，工单更新为新状态时仍显示本次操作结果', async ({ page }) => {
  test.setTimeout(180_000);
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const { orderId } = await seedOutsourcePrerequisites();
  await login(page, { from: `/orders/${orderId}`, username: E2E_USERS.owner!.username, password: E2E_PASSWORD });
  await expect(panel(page)).toBeVisible({ timeout: 30_000 });
  const result = page.getByText('操作已完成，工单已更新。', { exact: true });

  await holdOrder(page, '纸张库存不足', '缺少铜版纸');
  await expect(result).toBeVisible();
  expect((await readHoldState(orderId)).status).toBe('ON_HOLD');

  // 开始下一项操作时收起上一次的结果。
  await openResumeConfirmation(page, '纸张已经到厂');
  await expect(result).toHaveCount(0);
  await confirmResume(page);
  await expect(panel(page).getByRole('button', { name: /^暂停/ })).toBeVisible({ timeout: 30_000 });
  await expect(result).toBeVisible();
  expect((await readHoldState(orderId)).status).toBe('RELEASED');

  await withSupplyChainDb((db) => db.query(
    'UPDATE "Order" SET status=\'SHIPPED\',"confirmedFee"=100,"totalAmount"=100 WHERE id=$1', [orderId],
  ));
  await page.reload();
  await expect(result).toHaveCount(0);
  await panel(page).getByRole('button', { name: '结算', exact: true }).click();
  await page.getByRole('alertdialog').getByRole('button', { name: '结算', exact: true }).click();
  // 结算后没有待办，处理面板收起，结果仍在原处。
  const todo = page.getByRole('region', { name: '当前待办', exact: true });
  await expect(todo).toContainText('暂无待办', { timeout: 30_000 });
  await expect(panel(page)).toHaveCount(0);
  await expect(todo.getByText('操作已完成，工单已更新。', { exact: true })).toBeVisible();
  expect((await readHoldState(orderId)).status).toBe('SETTLED');
  expect(errors).toEqual([]);
});

test('旧页面的恢复说明不能解除新原因的暂停，核对新原因后可以恢复', async ({ page, context }) => {
  test.setTimeout(120_000);
  const { orderId } = await seedOutsourcePrerequisites();
  await login(page, { from: `/orders/${orderId}`, username: E2E_USERS.owner!.username, password: E2E_PASSWORD });
  await expect(panel(page)).toBeVisible({ timeout: 30_000 });
  await holdOrder(page, '纸张库存不足', '缺少铜版纸');

  const stalePage = await context.newPage();
  await stalePage.goto(`/orders/${orderId}`);
  await openResumeConfirmation(stalePage, '纸张已经到厂');

  await openResumeConfirmation(page, '已换用库存纸张');
  await confirmResume(page);
  await expect(panel(page).getByRole('button', { name: /^暂停/ })).toBeVisible();
  await holdOrder(page, '设计图有误', '第二款文字有误');
  const expected = {
    status: 'ON_HOLD',
    decisions: ['HOLD:缺少铜版纸', 'RESUME:已换用库存纸张', 'HOLD:第二款文字有误'],
  };
  expect(await readHoldState(orderId)).toEqual(expected);

  await confirmResume(stalePage);
  await expect(stalePage.getByText('暂停原因已变化，本次没有恢复生产。请核对当前暂停原因后重新填写。', { exact: true })).toBeVisible();
  expect(await readHoldState(orderId)).toEqual(expected);

  await panel(stalePage).getByRole('button', { name: '恢复生产', exact: true }).click();
  await expect(panel(stalePage).getByText('当前暂停原因：设计图有误，第二款文字有误', { exact: true })).toBeVisible();
  await expect(panel(stalePage).getByRole('textbox', { name: '裁决说明' })).toHaveValue('');
  await panel(stalePage).getByRole('textbox', { name: '裁决说明' }).fill('已更换正确设计图');
  await panel(stalePage).getByRole('button', { name: '确认恢复生产', exact: true }).click();
  await confirmResume(stalePage);
  await expect(stalePage.getByText('操作已完成，工单已更新。', { exact: true })).toBeVisible();
  expect(await readHoldState(orderId)).toEqual({ status: 'RELEASED', decisions: [...expected.decisions, 'RESUME:已更换正确设计图'] });
});

import { expect, test, type Page } from '@playwright/test';
import { detachedActionHeaders } from './_action-replay';
import { E2E_PASSWORD, E2E_USERS, login } from './_helpers';
import { assertSupplyChainIsolation, readCraftOutsourceFlag, readOutsourceScope, readOutsourceState, seedOutsourcePrerequisites, seedReadyOutsourceOrder, setOutsourceItemQuantities, withSupplyChainDb } from './_supply-chain-fixtures';

test.beforeEach(assertSupplyChainIsolation);

async function createStyleOutsource(page: Page, orderId: string, sequence: number) {
  await page.goto(`/foreman/outsource/new?orderId=${orderId}`);
  await page.getByRole('checkbox', { name: new RegExp(`^#${sequence} · 外协回归款${sequence}`) }).check();
  await page.getByLabel('外协厂名 *', { exact: true }).fill(`回归外协厂${sequence}`);
  await page.getByLabel('工艺 / 内容', { exact: true }).fill('纯彩印外协');
  const submitted = page.waitForRequest((request) =>
    request.method() === 'POST' && new URL(request.url()).pathname === '/foreman/outsource/new');
  await page.getByRole('button', { name: '创建并标记已发出', exact: true }).click();
  await page.waitForURL(/\/foreman\/outsource\/[a-z0-9_-]+$/i);
  return { id: new URL(page.url()).pathname.split('/').at(-1)!, request: await submitted };
}

async function receiveOutsource(page: Page) {
  await page.getByRole('button', { name: '标记已回货', exact: true }).click();
  await page.getByRole('alertdialog').getByRole('button', { name: '确认已回货', exact: true }).click();
  await expect(page.getByRole('button', { name: '标记已回货', exact: true })).toHaveCount(0);
}

async function submitPayment(page: Page, amount: string) {
  await page.getByLabel('本次付款金额（元）', { exact: true }).fill(amount);
  await page.getByRole('button', { name: '核对并记录外协付款', exact: true }).click();
  const confirmation = page.getByRole('alertdialog');
  await expect(confirmation).toBeVisible();
  const submitted = page.waitForRequest((request) => request.method() === 'POST' && new URL(request.url()).pathname === new URL(page.url()).pathname);
  await confirmation.getByRole('button', { name: '确认记录付款', exact: true }).click();
  return submitted;
}

test('逐款外协回货守住完成闸口；人工应付、部分付款和重试保留精确账本', async ({ page, context }) => {
  test.setTimeout(120_000);
  const fixture = await seedOutsourcePrerequisites();
  await login(page, { username: E2E_USERS.owner!.username, password: E2E_PASSWORD });
  const { id: firstId, request: creationRequest } = await test.step('第一款外协只冻结该款数量，回货不能冒领第二款', async () => {
    const first = await createStyleOutsource(page, fixture.orderId, 1);
    const firstId = first.id;
    const sent = await readOutsourceState(fixture.orderId);
    expect(sent.rows).toEqual([{ id: firstId, status: 'SENT', totalQty: 100, amount: null }]);
    expect(sent.snapshots).toEqual([{ outsourceOrderId: firstId, orderItemId: fixture.itemIds[0], quantity: 100 }]);
    await expect(page.getByRole('button', { name: '核对并记录外协付款', exact: true })).toHaveCount(0);
    await receiveOutsource(page);
    await expect(page.getByText('已标记回货，但工单尚未生产完工', { exact: true })).toBeVisible();
    await expect(page.getByText(/款式 2「外协回归款2」/)).toBeVisible();
    const received = await readOutsourceState(fixture.orderId);
    expect(received.order).toMatchObject({ status: 'RELEASED', completedAt: null, workOrderVersion: 1 });
    expect(received.completionLogs).toHaveLength(0);
    expect(received.rows[0]?.status).toBe('RECEIVED');
    expect(received.snapshots).toEqual(sent.snapshots);
    expect(received.payments).toHaveLength(0);
    return first;
  });

  await test.step('第二款回货后由正式完成服务写入当前版本完工事实', async () => {
    const { id: secondId } = await createStyleOutsource(page, fixture.orderId, 2);
    await receiveOutsource(page);
    await expect(page.getByText('外协单已标记回货', { exact: true })).toBeVisible();
    const completed = await readOutsourceState(fixture.orderId);
    expect(completed.order?.status).toBe('PACKING');
    expect(completed.order?.completedAt).not.toBeNull();
    expect(completed.completionLogs).toHaveLength(1);
    expect(completed.snapshots).toEqual([
      { outsourceOrderId: firstId, orderItemId: fixture.itemIds[0], quantity: 100 },
      { outsourceOrderId: secondId, orderItemId: fixture.itemIds[1], quantity: 200 },
    ]);
    expect(completed.rows.map((row) => row.status)).toEqual(['RECEIVED', 'RECEIVED']);
  });
  const completed = await readOutsourceState(fixture.orderId);
  await page.goto(`/foreman/outsource/${firstId}`);

  await test.step('金额未知不能付款，管理员按对账结果人工确认应付', async () => {
    await expect(page.getByText('请先确认外协应付金额，再记录付款。', { exact: true })).toBeVisible();
    await page.getByLabel('确认金额（元）', { exact: true }).fill('125.50');
    await page.getByLabel('确认 / 更正原因', { exact: true }).fill('按外协厂回货对账单确认');
    await page.getByRole('button', { name: '确认金额', exact: true }).click();
    await expect(page.getByText('已保存外协金额 ¥ 125.50', { exact: true })).toBeVisible();
    const confirmed = await readOutsourceState(fixture.orderId);
    expect(confirmed.rows[0]?.amount).toBe('125.50');
    expect(confirmed.changes).toEqual([{ outsourceOrderId: firstId, previousAmount: null, newAmount: '125.50', reason: '按外协厂回货对账单确认' }]);
  });

  await test.step('补价后重试最初未填金额的建单请求，返回原单并保留应付金额', async () => {
    const before = await readOutsourceState(fixture.orderId);
    const replay = await page.request.fetch(creationRequest, { headers: detachedActionHeaders(creationRequest) });
    try {
      expect(replay.status()).toBe(200);
      expect(await replay.text()).toContain(JSON.stringify({ status: 'success', id: firstId }));
    } finally {
      await replay.dispose();
    }
    expect(await readOutsourceState(fixture.orderId)).toEqual(before);
  });

  const stalePage = await context.newPage();
  await stalePage.goto(page.url());
  await expect(stalePage.getByLabel('本次付款金额（元）', { exact: true })).toBeVisible();
  try {
    await test.step('先付40.10，重放实际付款请求不重复入账', async () => {
      const paymentRequest = await submitPayment(page, '40.10');
      await expect(page.getByText('外协付款流水已记入', { exact: true })).toBeVisible();
      const paid = await readOutsourceState(fixture.orderId);
      expect(paid.payments).toHaveLength(1);
      expect(paid.payments[0]).toMatchObject({ outsourceOrderId: firstId, amount: '40.10' });
      const replay = await page.request.fetch(paymentRequest, { headers: detachedActionHeaders(paymentRequest) });
      expect(replay.status()).toBe(200);
      await replay.dispose();
      expect(await readOutsourceState(fixture.orderId)).toEqual(paid);
    });

    await test.step('旧页面按旧余额付款仍被服务端拒绝，账本不变', async () => {
      const before = await readOutsourceState(fixture.orderId);
      await submitPayment(stalePage, '125.50');
      await expect(stalePage.getByText('外协付款未记入', { exact: true })).toBeVisible();
      await expect(stalePage.getByText(/付款金额超出未付余额/)).toBeVisible();
      expect(await readOutsourceState(fixture.orderId)).toEqual(before);
    });

    await test.step('支付85.40尾款后精确结清，冻结数量和完工时间保持不变', async () => {
      await page.reload();
      await submitPayment(page, '85.40');
      await expect(page.getByText('该外协单已结清。', { exact: true })).toBeVisible();
      const final = await readOutsourceState(fixture.orderId);
      expect(final.payments.map((payment) => payment.amount)).toEqual(['40.10', '85.40']);
      expect(final.rows[0]?.amount).toBe('125.50');
      expect(final.order).toEqual(completed.order);
      expect(final.snapshots).toEqual(completed.snapshots);
      expect(final.completionLogs).toEqual(completed.completionLogs);
      await expect(page.getByRole('button', { name: '核对并记录外协付款', exact: true })).toHaveCount(0);
    });
  } finally {
    await stalePage.close();
  }
});

test('投产后在工艺字典取消外协标记，未回货的款式仍阻止完工', async ({ page }) => {
  test.setTimeout(120_000);
  const fixture = await seedReadyOutsourceOrder();
  const [, second] = fixture.crafts;
  await login(page, { username: E2E_USERS.owner!.username, password: E2E_PASSWORD });
  const { id: firstId } = await createStyleOutsource(page, fixture.orderId, 1);
  expect(await readOutsourceScope(fixture.orderId)).toEqual({ outsourceCraftIds: fixture.crafts.map((craft) => craft.id), outsourceScopeVersion: 1 });

  await page.goto(`/owner/rules/crafts/${second!.id}`);
  await page.getByRole('checkbox', { name: /^外协工艺/ }).uncheck();
  await page.getByRole('checkbox', { name: '风车机', exact: true }).check();
  await page.getByRole('button', { name: '保存修改', exact: true }).click();
  await expect.poll(() => readCraftOutsourceFlag(second!.id)).toBe(false);

  await page.goto(`/foreman/outsource/${firstId}`);
  await receiveOutsource(page);
  await expect(page.getByText(/款式 2「外协回归款2」/)).toBeVisible();
  const received = await readOutsourceState(fixture.orderId);
  expect(received.order).toMatchObject({ status: 'RELEASED', completedAt: null });
  expect(received.completionLogs).toHaveLength(0);
  await page.goto(`/orders/${fixture.orderId}`);
  await expect(page.getByText(/外协单缺失或数量未覆盖工单/).first()).toBeVisible();

  await createStyleOutsource(page, fixture.orderId, 2);
  await receiveOutsource(page);
  await expect(page.getByText('外协单已标记回货', { exact: true })).toBeVisible();
  const completed = await readOutsourceState(fixture.orderId);
  expect(completed.order?.completedAt).not.toBeNull();
  expect(completed.completionLogs).toHaveLength(1);
});

test('两款数量互换后，旧外协表单被拒绝并列出差异，重新勾选后按新数量创建', async ({ page }) => {
  test.setTimeout(120_000);
  const fixture = await seedOutsourcePrerequisites();
  const [firstItem, secondItem] = fixture.itemIds;
  await login(page, { username: E2E_USERS.owner!.username, password: E2E_PASSWORD });
  await page.goto(`/foreman/outsource/new?orderId=${fixture.orderId}`);
  const firstStyle = page.getByRole('checkbox', { name: /^#1 · 外协回归款1/ });
  const secondStyle = page.getByRole('checkbox', { name: /^#2 · 外协回归款2/ });
  await firstStyle.check();
  await secondStyle.check();
  await page.getByLabel('外协厂名 *', { exact: true }).fill('数量核对外协厂');
  await page.getByLabel('备注', { exact: true }).fill('先做第一款');
  const submit = page.getByRole('button', { name: '创建并标记已发出', exact: true });

  await setOutsourceItemQuantities([[firstItem, 200], [secondItem, 100]]);
  await submit.click();
  const refused = page.getByRole('alert').filter({ hasText: '款式数量已变化' });
  await expect(refused).toBeVisible();
  await expect(refused).toContainText('#1 · 外协回归款1：原为 100 个，现为 200 个');
  await expect(refused).toContainText('#2 · 外协回归款2：原为 200 个，现为 100 个');
  expect((await readOutsourceState(fixture.orderId)).rows).toHaveLength(0);

  await expect(page.getByRole('checkbox', { name: '#1 · 外协回归款1 · 数量 200', exact: true })).not.toBeChecked();
  await expect(page.getByRole('checkbox', { name: '#2 · 外协回归款2 · 数量 100', exact: true })).not.toBeChecked();
  await expect(page.getByLabel('外协厂名 *', { exact: true })).toHaveValue('数量核对外协厂');
  await expect(page.getByLabel('备注', { exact: true })).toHaveValue('先做第一款');
  await expect(submit).toBeDisabled();

  await firstStyle.check();
  await secondStyle.check();
  await submit.click();
  await page.waitForURL(/\/foreman\/outsource\/(?!new)[a-z0-9_-]+$/i);
  await receiveOutsource(page);
  await expect(page.getByText('外协单已标记回货', { exact: true })).toBeVisible();
  const received = await readOutsourceState(fixture.orderId);
  expect(received.rows).toMatchObject([{ status: 'RECEIVED', totalQty: 300 }]);
  expect(received.snapshots.map((row) => [row.orderItemId, row.quantity])).toEqual([[firstItem, 200], [secondItem, 100]]);
});

/** 第一款外协已回货、应付已确认 300 元，停在外协单页。 */
async function payableOutsource(page: Page) {
  const fixture = await seedOutsourcePrerequisites();
  await login(page, { username: E2E_USERS.owner!.username, password: E2E_PASSWORD });
  const { id } = await createStyleOutsource(page, fixture.orderId, 1);
  await receiveOutsource(page);
  await page.getByLabel('确认金额（元）', { exact: true }).fill('300');
  await page.getByLabel('确认 / 更正原因', { exact: true }).fill('按对账单确认');
  await page.getByRole('button', { name: '确认金额', exact: true }).click();
  await expect(page.getByLabel('本次付款金额（元）', { exact: true })).toBeVisible();
  return { ...fixture, id };
}

const paymentDetails = {
  paidAt: '2026-12-01T09:30',
  method: '银行转账',
  reference: 'LS-20261201-01',
  remark: '第一笔尾款',
};

function paymentFields(page: Page) {
  const amount = page.getByLabel('本次付款金额（元）', { exact: true });
  return {
    amount,
    paidAt: page.getByLabel('付款时间', { exact: true }),
    method: page.getByLabel('付款方式（选填）', { exact: true }),
    reference: page.getByLabel('付款流水号（选填）', { exact: true }),
    remark: page.getByLabel('备注（选填）', { exact: true }),
    requestKey: page.locator('form').filter({ has: amount }).locator('input[name="idempotencyKey"]'),
  };
}

async function fillPaymentDetails(page: Page) {
  const fields = paymentFields(page);
  await fields.paidAt.fill(paymentDetails.paidAt);
  await fields.method.fill(paymentDetails.method);
  await fields.reference.fill(paymentDetails.reference);
  await fields.remark.fill(paymentDetails.remark);
}

async function expectPaymentDetailsKept(page: Page) {
  const fields = paymentFields(page);
  await expect(fields.paidAt).toHaveValue(paymentDetails.paidAt);
  await expect(fields.method).toHaveValue(paymentDetails.method);
  await expect(fields.reference).toHaveValue(paymentDetails.reference);
  await expect(fields.remark).toHaveValue(paymentDetails.remark);
}

test('外协付款金额超过两位小数时，在确认前提示并保留已填内容', async ({ page }) => {
  test.setTimeout(120_000);
  const fixture = await payableOutsource(page);
  const fields = paymentFields(page);
  await fillPaymentDetails(page);
  await fields.amount.fill('10.123');
  await page.getByRole('button', { name: '核对并记录外协付款', exact: true }).click();
  await expect.poll(() => fields.amount.evaluate((input: HTMLInputElement) => input.validationMessage))
    .toBe('付款金额格式不合法（最多 10 位整数、2 位小数）');
  await expect(page.getByRole('alertdialog')).toHaveCount(0);
  await expect(fields.amount).toHaveValue('10.123');
  await expectPaymentDetailsKept(page);
  expect((await readOutsourceState(fixture.orderId)).payments).toHaveLength(0);

  await fields.amount.fill('10.12');
  await page.getByRole('button', { name: '核对并记录外协付款', exact: true }).click();
  await expect(page.getByRole('alertdialog')).toContainText('本次付款：¥ 10.12');
});

test('外协付款被拒绝后保留付款时间、方式、流水号、备注和请求，成功后再清空', async ({ page, context }) => {
  test.setTimeout(120_000);
  const fixture = await payableOutsource(page);
  const stalePage = await context.newPage();
  try {
    await stalePage.goto(page.url());
    await expect(paymentFields(stalePage).amount).toBeVisible();

    await submitPayment(page, '250');
    await expect(page.getByText('外协付款流水已记入', { exact: true })).toBeVisible();
    await expect(paymentFields(page).amount).toHaveValue('');

    const stale = paymentFields(stalePage);
    const requestKey = await stale.requestKey.inputValue();
    await fillPaymentDetails(stalePage);
    await submitPayment(stalePage, '100');
    await expect(stalePage.getByText(/付款金额超出未付余额/)).toBeVisible();
    await expect(stale.amount).toHaveValue('100');
    await expectPaymentDetailsKept(stalePage);
    await expect(stale.requestKey).toHaveValue(requestKey);
    expect((await readOutsourceState(fixture.orderId)).payments.map((payment) => payment.amount)).toEqual(['250.00']);

    // 留 20 元未付，付款表单仍在页面上，可以核对成功后的清空。
    await submitPayment(stalePage, '30');
    await expect(stalePage.getByText('外协付款流水已记入', { exact: true })).toBeVisible();
    await expect(stale.method).toHaveValue('');
    await expect(stale.reference).toHaveValue('');
    await expect(stale.remark).toHaveValue('');
    await expect(stale.requestKey).not.toHaveValue(requestKey);
    const paid = await readOutsourceState(fixture.orderId);
    expect(paid.payments.map((payment) => payment.amount)).toEqual(['250.00', '30.00']);
    const [saved] = await withSupplyChainDb(async (db) => (await db.query(
      `SELECT to_char(("paidAt" AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Shanghai', 'YYYY-MM-DD"T"HH24:MI') AS local, method, reference, remark
         FROM "OutsourcePayment" WHERE id=$1`, [paid.payments[1]!.id],
    )).rows);
    expect(saved).toEqual({ local: paymentDetails.paidAt, method: paymentDetails.method, reference: paymentDetails.reference, remark: paymentDetails.remark });
  } finally {
    await stalePage.close();
  }
});

test('销售角色不能通过已知工单进入外协创建页面', async ({ page }) => {
  const fixture = await seedOutsourcePrerequisites();
  await login(page, { username: E2E_USERS.sales!.username, password: E2E_PASSWORD });
  await page.goto(`/foreman/outsource/new?orderId=${fixture.orderId}`);
  await expect(page).not.toHaveURL(/\/foreman\/outsource/);
  await expect(page.getByRole('button', { name: '创建并标记已发出', exact: true })).toHaveCount(0);
  expect((await readOutsourceState(fixture.orderId)).rows).toHaveLength(0);
});

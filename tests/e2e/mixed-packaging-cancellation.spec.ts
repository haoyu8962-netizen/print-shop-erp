import { randomUUID } from 'node:crypto';
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Browser, type Page } from '@playwright/test';
import { prepareScanProduction } from './_assigned-production';
import { addDesignToOrder } from './_order-draft';
import { expectReadableAcrossThemes } from './_viewport-themes';
import { E2E_PASSWORD, E2E_USERS, getUserIdByUsername, login, selectExternalSalesForAdminOrder, submitDraftOrderAndWait, withDb } from './_helpers';

async function asUser(browser: Browser, username: string, path: string, errors: string[], work: (page: Page) => Promise<void>) {
  const context = await browser.newContext({ baseURL: test.info().project.use.baseURL });
  try {
    const page = await context.newPage();
    page.on('pageerror', error => errors.push(error.message));
    await login(page, { username, password: E2E_PASSWORD, from: path });
    await work(page);
  } finally { await context.close(); }
}

/** 管理员从新建工单页建立两款混装工单并提交，每袋各装 unitsPerBag 个。 */
async function createMixedOrder(page: Page, [first, second]: readonly [number, number], unitsPerBag: number): Promise<string> {
  await selectExternalSalesForAdminOrder(page);
  await page.getByRole('textbox', { name: '工单名称', exact: true }).fill(`混装取消 ${randomUUID().slice(0, 8)}`);
  await page.getByRole('spinbutton', { name: '数量', exact: true }).fill(String(first));
  await page.getByRole('button', { name: '＋ 添加设计款', exact: true }).click();
  await page.getByRole('textbox', { name: '设计款名称', exact: true }).fill('第二设计款');
  await page.getByRole('spinbutton', { name: '数量', exact: true }).fill(String(second));
  await page.getByRole('group', { name: '包装方式', exact: true }).getByRole('button', { name: '混装', exact: true }).click();
  const packs = page.getByRole('spinbutton', { name: '每包数量', exact: true });
  await expect(packs).toHaveCount(2);
  await packs.nth(0).fill(String(unitsPerBag));
  await packs.nth(1).fill(String(unitsPerBag));
  await page.getByRole('textbox', { name: '收货地址', exact: true }).fill('张先生 13800138000 广东省佛山市南海区测试路1号');
  const save = page.getByRole('button', { name: '保存草稿', exact: true });
  await expect(save).toBeEnabled({ timeout: 30_000 });
  await save.click();
  await page.waitForURL(/\/orders\/(?!new\b)[a-z0-9]+$/, { timeout: 45_000 });
  const id = new URL(page.url()).pathname.split('/')[2]!;
  await addDesignToOrder(id);
  await page.reload();
  await submitDraftOrderAndWait(page);
  return id;
}

async function requestCancellation(browser: Browser, id: string, errors: string[]) {
  await asUser(browser, E2E_USERS.sales.username, `/orders/${id}#change-request`, errors, async sales => {
    const requests = sales.locator('#change-request');
    await requests.getByLabel('取消原因', { exact: true }).fill('客户不再需要');
    await requests.getByRole('button', { name: '提交取消申请', exact: true }).click();
    await expect(sales.getByRole('button', { name: '撤回申请', exact: true })).toBeVisible();
  });
}

const orderFacts = (id: string) => withDb(async db => {
  const order = (await db.query<{ status: string; settledFee: string | null }>('SELECT status::text, "settledFee"::text FROM "Order" WHERE id=$1', [id])).rows[0]!;
  const log = (await db.query<{ changedFields: Record<string, { after: unknown }> }>(
    `SELECT "changedFields" FROM "OrderLog" WHERE "orderId"=$1 AND action='CHANGE_REQUEST_CANCEL_APPROVED'`, [id])).rows[0];
  return { ...order, reason: log?.changedFields.settlementAdjustmentReason?.after, calculation: log?.changedFields.calculation?.after,
    bagging: (log?.changedFields.calculationComponents?.after as { bagging?: string } | undefined)?.bagging,
    producedAllocation: (log?.changedFields.producedAllocation?.after as Array<{ producedQty: number }> | undefined)?.map(row => row.producedQty),
    allocationReason: log?.changedFields.producedAllocationReason?.after };
});

test('混装只有一款已产时，管理员清点后核定金额并批准取消', async ({ page, browser }) => {
  test.setTimeout(240_000);
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await login(page, { from: '/orders/new' });
  const id = await createMixedOrder(page, [1000, 1000], 1);
  await expect.poll(async () => (await orderFacts(id)).status).toBe('CONFIRMED');
  const workerId = await getUserIdByUsername(E2E_USERS.workerHandPress.username);
  await page.goto(`/orders/production?ids=${id}`);
  await page.getByRole('combobox', { name: '局部烫金 · 2000 个' }).selectOption(workerId);
  await page.getByRole('button', { name: '核对排单' }).click();
  await page.getByRole('button', { name: '发布排单', exact: true }).click();
  await expect(page.getByRole('status')).toContainText('已安排 1 张工单');
  const jobId = await withDb(async db => (await db.query<{ id: string }>('SELECT id FROM "ProductionJob" WHERE "orderId"=$1', [id])).rows[0]!.id);

  await asUser(browser, E2E_USERS.workerHandPress.username, `/worker/tasks/${jobId}`, errors, async worker => {
    await worker.getByText('实际数量与计划不一致？上报数量').click();
    await worker.getByLabel('实际完成数量').fill('1000');
    await worker.getByLabel('数量修改原因').fill('只做完第一款');
    await worker.getByRole('button', { name: '提交数量审批', exact: true }).click();
    await expect(worker.getByRole('status')).toContainText('数量待审批');
  });
  await page.goto(`/orders/${id}#detail-production-records`);
  const perStyle = page.getByRole('group', { name: '逐款实际数量' }).getByRole('spinbutton');
  await expect(perStyle).toHaveCount(2);
  await perStyle.nth(0).fill('1000');
  await perStyle.nth(1).fill('0');
  await page.getByLabel('核定或补登记说明').fill('逐箱核实');
  await page.getByRole('button', { name: '核定并登记完成' }).click();
  await expect.poll(() => withDb(async db => (await db.query('SELECT status::text FROM "ProductionJob" WHERE id=$1', [jobId])).rows[0].status)).toBe('COMPLETED');

  await requestCancellation(browser, id, errors);

  await page.goto(`/orders/${id}`);
  const panel = page.locator('[data-slot="admin-order-decision-panel"]');
  await panel.getByRole('button', { name: '批准取消', exact: true }).click();
  await panel.getByRole('spinbutton', { name: '已产数量', exact: true }).fill('1000');
  await panel.getByRole('button', { name: '计算参考价', exact: true }).click();
  await expect(panel.getByText(/参考价未计入这部分包装费。请清点已装数量/)).toBeVisible();
  const fee = panel.getByRole('textbox', { name: '最终结算金额', exact: true });
  const submit = panel.getByRole('button', { name: '确认取消并结算工单', exact: true });
  await expect(fee).toHaveValue('');
  await expect(submit).toBeDisabled();
  for (const [width, height, colorScheme] of [[375, 667, 'light'], [375, 667, 'dark'], [1280, 800, 'dark'], [1280, 800, 'light']] as const) {
    await page.setViewportSize({ width, height });
    await page.emulateMedia({ colorScheme, reducedMotion: 'reduce' });
    await page.evaluate(theme => {
      localStorage.setItem('erp-theme', theme);
      document.documentElement.classList.toggle('dark', theme === 'dark');
      document.documentElement.dataset.theme = theme;
      document.documentElement.style.colorScheme = theme;
    }, colorScheme);
    await expect.poll(() => page.evaluate(() => document.getAnimations().filter(animation => animation.playState === 'running' || animation.pending).length)).toBe(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(1);
    await fee.locator('xpath=ancestor::label/..').evaluate(element => element.setAttribute('data-e2e-settlement-review', ''));
    expect((await new AxeBuilder({ page }).include('[data-e2e-settlement-review]').withTags(['wcag2a', 'wcag2aa']).analyze()).violations).toEqual([]);
    await panel.screenshot({ path: test.info().outputPath(`mixed-cancel-${width}-${colorScheme}.png`) });
  }
  await fee.fill('200.00');
  await expect(submit).toBeDisabled();
  await panel.getByRole('textbox', { name: '结算调整原因' }).fill('现场清点，尚未装袋');
  await submit.click();
  await page.getByRole('alertdialog').getByRole('button', { name: '确认取消并结算工单', exact: true }).click();
  await expect.poll(async () => (await orderFacts(id)).status).toBe('CANCELLED');
  expect(await orderFacts(id)).toMatchObject({ producedAllocation: [1000, 0], status: 'CANCELLED', settledFee: '200.00', reason: '现场清点，尚未装袋', calculation: 'MIXED_PACKAGING_MANUAL_V1', bagging: '0.00' });
  expect(errors).toEqual([]);
});

test('已派工尚未核实是否生产时，计算取消参考价提示先核实该师傅的生产情况', async ({ page, browser }) => {
  test.setTimeout(240_000);
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await login(page, { from: '/orders/new' });
  const id = await createMixedOrder(page, [1000, 1000], 1);
  await expect.poll(async () => (await orderFacts(id)).status).toBe('CONFIRMED');
  const workerId = await getUserIdByUsername(E2E_USERS.workerHandPress.username);
  await page.goto(`/orders/production?ids=${id}`);
  await page.getByRole('combobox', { name: '局部烫金 · 2000 个' }).selectOption(workerId);
  await page.getByRole('button', { name: '核对排单' }).click();
  await page.getByRole('button', { name: '发布排单', exact: true }).click();
  await expect(page.getByRole('status')).toContainText('已安排 1 张工单');
  await requestCancellation(browser, id, errors);

  await page.goto(`/orders/${id}`);
  const panel = page.locator('[data-slot="admin-order-decision-panel"]');
  await panel.getByRole('button', { name: '批准取消', exact: true }).click();
  await panel.getByRole('spinbutton', { name: '已产数量', exact: true }).fill('0');
  await panel.getByRole('button', { name: '计算参考价', exact: true }).click();
  await expect(panel.getByText(/请先核实.+的局部烫金是否已生产；已做请补登记，未做请记录核对依据/)).toBeVisible();
  await expect(panel.getByText('参考结算价计算失败，请稍后重试。')).toHaveCount(0);
  await expect(panel.getByRole('textbox', { name: '最终结算金额', exact: true })).toHaveValue('');
  expect(await orderFacts(id)).toMatchObject({ status: 'RELEASED', settledFee: null });
  expect(await withDb(async db => (await db.query<{ status: string }>(
    `SELECT status::text FROM "OrderChangeRequest" WHERE "orderId"=$1`, [id])).rows.map(row => row.status))).toEqual(['PENDING']);
  expect(errors).toEqual([]);
});

test('只登记合计数量的混装工单，管理员逐款填写清点数量后按参考价取消', async ({ page, browser }) => {
  test.setTimeout(240_000);
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await login(page, { from: '/orders/new' });
  const id = await createMixedOrder(page, [500, 496], 5);
  await expect.poll(async () => (await orderFacts(id)).status).toBe('CONFIRMED');
  const workerId = await getUserIdByUsername(E2E_USERS.workerHandPress.username);
  prepareScanProduction(`
    const { foiling } = await facts.release('${id}');
    await facts.report(foiling[0].id, { id: '${workerId}', role: 'WORKER' }, 490, 490);
    return foiling.length;
  `);
  await requestCancellation(browser, id, errors);

  await page.goto(`/orders/${id}`);
  const panel = page.locator('[data-slot="admin-order-decision-panel"]');
  await panel.getByRole('button', { name: '批准取消', exact: true }).click();
  await panel.getByRole('spinbutton', { name: '已产数量', exact: true }).fill('490');
  const calculate = panel.getByRole('button', { name: '计算参考价', exact: true });
  const submit = panel.getByRole('button', { name: '确认取消并结算工单', exact: true });
  const fee = panel.getByRole('textbox', { name: '最终结算金额', exact: true });
  await calculate.click();
  await expect(panel.getByText(/按计划数量推算：.*246 个.*244 个/)).toBeVisible();
  await expect(fee).toHaveValue('');

  await panel.getByRole('button', { name: '逐款填写已产数量', exact: true }).click();
  const counts = panel.getByRole('group', { name: '逐款已产数量' }).getByRole('spinbutton');
  await expect(counts).toHaveCount(2);
  await counts.nth(0).fill('245');
  await counts.nth(1).fill('245');
  await calculate.click();
  await expect(fee).toHaveValue(/^\d+\.\d{2}$/);
  const reference = await fee.inputValue();
  await expect(submit).toBeDisabled();
  await expectReadableAcrossThemes(page, '[data-slot="cancellation-produced-items"]', 'cancel-produced-items');
  await panel.getByRole('textbox', { name: '裁决说明' }).fill('现场清点各 245 个');
  await submit.click();
  await page.getByRole('alertdialog').getByRole('button', { name: '确认取消并结算工单', exact: true }).click();
  await expect.poll(async () => (await orderFacts(id)).status).toBe('CANCELLED');
  expect(await orderFacts(id)).toMatchObject({ settledFee: reference, calculation: 'CURRENT_PUBLISHED_ENGINE_V1',
    producedAllocation: [245, 245], allocationReason: '现场清点各 245 个' });
  expect(errors).toEqual([]);
});

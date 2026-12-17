import { randomUUID } from 'node:crypto';
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Browser, type Page } from '@playwright/test';
import { E2E_PASSWORD, E2E_USERS, getUserIdByUsername, login, withDb } from './_helpers';

const designUrl = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aMioAAAAASUVORK5CYII=';

async function asUser<T>(browser: Browser, username: string, path: string, errors: string[], work: (page: Page) => Promise<T>): Promise<T> {
  const context = await browser.newContext({ baseURL: test.info().project.use.baseURL });
  try {
    const page = await context.newPage();
    page.on('pageerror', error => errors.push(error.message));
    await login(page, { username, password: E2E_PASSWORD, from: path });
    return await work(page);
  } finally { await context.close(); }
}

const orderFacts = (id: string) => withDb(async db => {
  const order = (await db.query<{ status: string; confirmedFee: string | null; settledFee: string | null }>(
    'SELECT status::text, "confirmedFee"::text, "settledFee"::text FROM "Order" WHERE id=$1', [id])).rows[0]!;
  const request = (await db.query<{ status: string; producedQty: number | null; settleFee: string | null }>(
    'SELECT status::text, "producedQty", "settleFee"::text FROM "OrderChangeRequest" WHERE "orderId"=$1', [id])).rows[0] ?? null;
  const log = (await db.query<{ changedFields: Record<string, { after: unknown }> }>(
    `SELECT "changedFields" FROM "OrderLog" WHERE "orderId"=$1 AND action='CHANGE_REQUEST_CANCEL_APPROVED'`, [id])).rows[0] ?? null;
  return { order, request, audit: log && Object.fromEntries(['referenceSettleFee', 'settledFee', 'settlementDelta', 'settlementAdjustmentReason', 'calculation'].map(key => [key, log.changedFields[key]?.after])) };
});

async function createProof(page: Page): Promise<string> {
  await page.getByRole('button', { name: '打样', exact: true }).click();
  await page.getByRole('spinbutton', { name: '数量', exact: true }).fill('1000');
  await page.getByLabel('收货人', { exact: true }).fill('打样取消验收');
  await page.getByLabel('手机号', { exact: true }).fill('13800000000');
  await page.getByLabel('收件省份').selectOption('广东');
  await page.getByLabel('收货地址', { exact: true }).fill('广东省佛山市测试路1号');
  await page.getByRole('button', { name: '核对费用', exact: true }).click();
  const save = page.getByRole('button', { name: '保存工单', exact: true });
  await expect(save).toBeEnabled({ timeout: 30_000 });
  await save.click();
  await page.getByRole('button', { name: '查看已保存工单', exact: true }).click();
  await page.waitForURL(/\/orders\/(?!new$)[a-z0-9]+$/);
  const id = page.url().split('/').pop()!;
  // 隔离环境没有对象存储，设计图直接登记；其余写入都经过真实页面。
  await withDb(db => db.query(`INSERT INTO "OrderItemDesign" (id,"orderItemId","fileType","fileUrl","fileName","fileSize","uploadedBy")
    SELECT $1,i.id,'IMAGE',$2,'fixture.png',68,o."createdById" FROM "OrderItem" i JOIN "Order" o ON o.id=i."orderId" WHERE o.id=$3`, [randomUUID(), designUrl, id]));
  await page.reload();
  await page.getByRole('button', { name: '提交工单', exact: true }).click();
  await page.getByRole('button', { name: '确认最新报价并提交', exact: true }).click();
  await expect.poll(async () => (await orderFacts(id)).order.status, { timeout: 30_000 }).toBe('PENDING_FACTORY');
  return id;
}

async function priceAndAssign(page: Page, id: string, workerId: string) {
  await page.goto(`/orders/${id}`);
  await page.getByRole('button', { name: '录入人工核价', exact: true }).click();
  await page.getByLabel('整单总价（元）').fill('88.00');
  await page.getByLabel('定价依据', { exact: true }).fill('打样整单价');
  await page.getByRole('button', { name: '确认工厂核价', exact: true }).click();
  await expect.poll(async () => (await orderFacts(id)).order).toMatchObject({ status: 'CONFIRMED', confirmedFee: '88.00' });
  await page.goto(`/orders/production?ids=${id}`);
  await page.getByRole('combobox', { name: '局部烫金 · 1000 个' }).selectOption(workerId);
  await page.getByRole('button', { name: '核对排单' }).click();
  await page.getByRole('button', { name: '发布排单', exact: true }).click();
  await expect(page.getByRole('status')).toContainText('已安排 1 张工单');
  return withDb(async db => (await db.query<{ id: string }>('SELECT id FROM "ProductionJob" WHERE "orderId"=$1', [id])).rows[0]!.id);
}

test('整单价 88 元的打样发货结算后，管理端与销售端的打样费和合计都不再标为估价', async ({ page, browser }) => {
  test.setTimeout(240_000);
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  const id = await asUser(browser, E2E_USERS.sales.username, '/orders/new', errors, createProof);
  await login(page, { from: '/orders' });
  await priceAndAssign(page, id, await getUserIdByUsername(E2E_USERS.workerHandPress.username));

  await page.goto(`/orders/${id}`);
  const shipment = page.locator('#detail-delivery-records li').filter({ has: page.getByRole('textbox', { name: '运单号', exact: true }) }).first();
  await shipment.getByRole('textbox', { name: '运单号', exact: true }).fill('ZT-PROOF-1');
  await shipment.getByRole('combobox', { name: '物流公司', exact: true }).selectOption('ZTO');
  await shipment.getByRole('button', { name: '确认该地址已发货', exact: true }).click();
  await page.getByRole('alertdialog').getByRole('button', { name: '确认发货', exact: true }).click();
  await expect.poll(async () => (await orderFacts(id)).order, { timeout: 30_000 }).toEqual({ status: 'SETTLED', confirmedFee: '88.00', settledFee: '88.00' });
  expect(await withDb(async db => (await db.query(`SELECT "businessKey"::text AS key, status::text, amount::text, "overrideReason" AS reason FROM "OrderCustomerCharge" WHERE "orderId"=$1`, [id])).rows))
    .toEqual([{ key: 'ORDER:PROOF:TOTAL', status: 'FINAL', amount: '88.00', reason: '打样整单价' }]);

  await page.goto(`/orders/${id}`);
  const fees = page.getByRole('region', { name: '整单费用', exact: true });
  await expect(fees).toContainText('88.00');
  await expect(fees).not.toContainText('估');
  await asUser(browser, E2E_USERS.sales.username, `/orders/${id}`, errors, async sales => {
    const salesFees = sales.locator('[data-slot="sales-order-detail"] section').filter({ has: sales.getByRole('heading', { name: '费用', exact: true }) });
    await expect(salesFees).toContainText('88.00');
    await expect(salesFees).not.toContainText('估');
    const { orderNo } = await withDb(async db => (await db.query<{ orderNo: string }>('SELECT "orderNo" FROM "Order" WHERE id=$1', [id])).rows[0]!);
    await sales.goto(`/orders?q=${encodeURIComponent(orderNo)}`);
    const listed = sales.locator('li,tr').filter({ has: sales.locator(`a[href="/orders/${id}"]`) }).first();
    await expect(listed).toContainText('88.00');
    await expect(listed).not.toContainText('估');
  });
  expect(errors).toEqual([]);
});

for (const produced of [1000, 500] as const) {
  test(`整单价 88 元的打样已产 ${produced} 个后取消，参考价不再加收各项费用`, async ({ page, browser }) => {
    test.setTimeout(240_000);
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    const id = await asUser(browser, E2E_USERS.sales.username, '/orders/new', errors, createProof);
    await login(page, { from: '/orders' });
    const jobId = await priceAndAssign(page, id, await getUserIdByUsername(E2E_USERS.workerHandPress.username));
    await asUser(browser, E2E_USERS.workerHandPress.username, `/worker/tasks/${jobId}`, errors, async worker => {
      if (produced === 1000) {
        await worker.getByRole('button', { name: '完成生产', exact: true }).click();
        await worker.getByRole('button', { name: '确认完成 1000 个', exact: true }).click();
        await expect(worker.getByText('已登记完成', { exact: true })).toBeVisible();
      } else {
        await worker.getByText('实际数量与计划不一致？上报数量').click();
        await worker.getByLabel('实际完成数量').fill(String(produced));
        await worker.getByLabel('数量修改原因').fill('仅完成部分数量');
        await worker.getByRole('button', { name: '提交数量审批', exact: true }).click();
        await expect(worker.getByRole('status')).toContainText('数量待审批');
      }
    });
    if (produced !== 1000) {
      await page.goto(`/orders/${id}#detail-production-records`);
      await page.getByLabel('核定或补登记说明').fill('逐箱核实');
      await page.getByRole('button', { name: '核定并登记完成' }).click();
      await expect.poll(() => withDb(async db => (await db.query('SELECT status::text FROM "ProductionJob" WHERE id=$1', [jobId])).rows[0].status)).toBe('COMPLETED');
    }
    await asUser(browser, E2E_USERS.sales.username, `/orders/${id}#change-request`, errors, async sales => {
      const requests = sales.locator('#change-request');
      await requests.getByLabel('取消原因', { exact: true }).fill('客户不再需要');
      await requests.getByRole('button', { name: '提交取消申请', exact: true }).click();
      await expect(sales.getByRole('button', { name: '撤回申请', exact: true })).toBeVisible();
    });

    await page.goto(`/orders/${id}`);
    const panel = page.locator('[data-slot="admin-order-decision-panel"]');
    await panel.getByRole('button', { name: '批准取消', exact: true }).click();
    await panel.getByRole('spinbutton', { name: '已产数量', exact: true }).fill(String(produced));
    await panel.getByRole('button', { name: '计算参考价', exact: true }).click();
    await expect(panel.getByText('打样整单价 ¥ 88.00', { exact: true })).toBeVisible();
    const fee = panel.getByRole('textbox', { name: '最终结算金额', exact: true });
    const submit = panel.getByRole('button', { name: '确认取消并结算工单', exact: true });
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
      // 只扫描结算核对区：数量、整单价说明、最终金额和依据。
      await fee.locator('xpath=ancestor::label/..').evaluate(element => element.setAttribute('data-e2e-settlement-review', ''));
      expect((await new AxeBuilder({ page }).include('[data-e2e-settlement-review]').withTags(['wcag2a', 'wcag2aa']).analyze()).violations).toEqual([]);
      await panel.screenshot({ path: test.info().outputPath(`proof-cancel-${width}-${colorScheme}.png`) });
    }
    if (produced === 1000) {
      await expect(fee).toHaveValue('88.00');
    } else {
      await expect(fee).toHaveValue('');
      await expect(submit).toBeDisabled();
      await fee.fill('44.00');
      await expect(submit).toBeDisabled();
      await panel.getByRole('textbox', { name: '结算调整原因' }).fill('完成一半，与客户核定');
    }
    await submit.click();
    await page.getByRole('alertdialog').getByRole('button', { name: '确认取消并结算工单', exact: true }).click();
    await expect.poll(async () => (await orderFacts(id)).order.status).toBe('CANCELLED');
    expect(await orderFacts(id)).toEqual(produced === 1000 ? {
      order: { status: 'CANCELLED', confirmedFee: '88.00', settledFee: '88.00' },
      request: { status: 'APPROVED', producedQty: 1000, settleFee: '88.00' },
      audit: { referenceSettleFee: '88.00', settledFee: '88.00', settlementDelta: '0.00', settlementAdjustmentReason: null, calculation: 'PROOF_ORDER_TOTAL_V1' },
    } : {
      order: { status: 'CANCELLED', confirmedFee: '88.00', settledFee: '44.00' },
      request: { status: 'APPROVED', producedQty: 500, settleFee: '44.00' },
      audit: { referenceSettleFee: '88.00', settledFee: '44.00', settlementDelta: '-44.00', settlementAdjustmentReason: '完成一半，与客户核定', calculation: 'PROOF_PARTIAL_MANUAL_V1' },
    });
    expect(errors).toEqual([]);
  });
}

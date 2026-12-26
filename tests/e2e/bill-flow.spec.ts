import { Client } from 'pg';
import { test, expect, type Page } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { expectViewportGate } from '../visual/ui-gates';
import { readWorkbookSheets } from '../durable/_xlsx';
import { selectBillTheme, waitForBillPaint } from './_bill-ui';
import {
  login,
  uniqueSuffix,
  E2E_PASSWORD,
  E2E_USERS,
  seedSettledExternalSalesOrder,
  midPreviousShanghaiMonth,
  withDb,
} from './_helpers';

// Keep immutable financial facts in a fresh E2E-only ownership scope. These
// fixtures are never deleted or recycled to make a later run pass.
function requireIsolatedDatabase(): void {
  if (process.env.E2E_APPEND_ONLY_DATABASE_ISOLATED !== '1') {
    throw new Error('账单事务测试必须使用独立 E2E_DATABASE_URL');
  }
}

async function readBill(agentUserId: string, period: string) {
  requireIsolatedDatabase();
  const db = new Client({ connectionString: process.env.DATABASE_URL });
  await db.connect();
  try {
    const bills = await db.query<{
      id: string;
      status: string;
      totalAmount: string;
      confirmedAt: Date | null;
      paidAt: Date | null;
    }>(
      'SELECT id, status::text, "totalAmount"::text, "confirmedAt", "paidAt" FROM "AgentMonthlyBill" WHERE "agentUserId"=$1 AND period=$2',
      [agentUserId, period],
    );
    expect(bills.rows).toHaveLength(1);
    const bill = bills.rows[0]!;
    const items = await db.query(
      'SELECT "orderId", "settledFeeSnapshot"::text, "orderNoSnapshot", "settledAtSnapshot", "workOrderVersionSnapshot", "settlementDetailSnapshot" FROM "AgentMonthlyBillItem" WHERE "billId"=$1 ORDER BY id',
      [bill.id],
    );
    const receipts = await db.query(
      'SELECT id, amount::text, "idempotencyKey", "referenceNo", "receivedAt" FROM "AgentMonthlyBillReceipt" WHERE "billId"=$1',
      [bill.id],
    );
    const credits = await db.query(
      'SELECT credit.id, credit."requestedAmount"::text, credit.reason FROM "AgentMonthlyBillCredit" credit JOIN "AgentMonthlyBillItem" item ON item.id=credit."sourceItemId" WHERE item."billId"=$1 ORDER BY credit.id',
      [bill.id],
    );
    return { bill, items: items.rows, receipts: receipts.rows, credits: credits.rows };
  } finally {
    await db.end();
  }
}

async function generateDraft(page: Page, period: string, scriptsPending = false): Promise<void> {
  const form = page.locator('form').filter({ has: page.locator('#agent-bill-period') });
  await page.getByLabel('结算发生月', { exact: true }).fill(period);
  await page.getByRole('button', { name: '生成或更新草稿', exact: true }).click({ noWaitAfter: scriptsPending });
  await expect(form.getByText(new RegExp(`^${period} 账单：新建 \\d+ 张，更新草稿 \\d+ 张(?:，已确认的 \\d+ 张未改动)?$`, 'u'))).toBeVisible();
  await expect(form).toHaveAttribute('aria-busy', 'false');
  await expect(page.getByRole('button', { name: '生成或更新草稿', exact: true })).toBeEnabled();
}

for (const mode of ['hydrated', 'native'] as const) {
  test.describe(`代理商月度账单 v2 全链 — ${mode}`, () => {
    if (mode === 'native') test.use({ javaScriptEnabled: false });

    test('生成 → 冻结 → 收款与重试 → 负项，保持金额和历史成员', async ({ page }) => {
      test.setTimeout(90_000);
      requireIsolatedDatabase();
      const fixture = await seedSettledExternalSalesOrder({
        customerRef: `e2e-agent-bill-${uniqueSuffix()}`,
        settledFee: '5000.00',
        settledAt: midPreviousShanghaiMonth(),
      });
      const pageErrors: string[] = [];
      page.on('pageerror', (error) => pageErrors.push(error.message));

      await test.step('旧入口切换到月账单，验证真实页面已可交互', async () => {
        await login(page, { from: '/owner/bills', username: E2E_USERS.owner!.username, password: E2E_PASSWORD });
        await page.waitForURL(/\/owner\/agent-bills(?:\?.*)?$/);
        await expect(page.getByRole('heading', { name: '外部销售月账单', exact: true })).toBeVisible();
        if (mode === 'hydrated') {
          await checkMenuReady(page);
        } else {
          await expect(page.locator('input[name^="$ACTION_"]').first()).toBeAttached();
        }
      });

      await test.step('生成草稿与重复生成均完成，不重复归集成员', async () => {
        await generateDraft(page, fixture.period);
        await generateDraft(page, fixture.period);
        const state = await readBill(fixture.agentUserId, fixture.period);
        expect(state.bill.status).toBe('DRAFT');
        expect(state.bill.totalAmount).toBe('5000.00');
        expect(state.items).toHaveLength(1);
        expect(state.items[0]).toMatchObject({ orderId: fixture.orderId, settledFeeSnapshot: '5000.00', settlementDetailSnapshot: { schemaVersion: 1, processingAmount: '5000.00' } });
        expect(state.receipts).toHaveLength(0);
        await page.goto(`/owner/agent-bills?period=${fixture.period}&agentUserId=${fixture.agentUserId}`);
        await expect(page.getByRole('button', { name: /导出当前结果/u })).toBeVisible();
        const row = page.locator('table tbody tr').filter({ hasText: fixture.agentDisplayName });
        await expect(row).toContainText('草稿');
        await row.getByRole('link', { name: '详情', exact: true }).click();
        await page.waitForURL((url) => url.pathname === `/owner/agent-bills/${state.bill.id}`);
        await expect(page.getByRole('heading', { name: '账单明细', exact: true })).toBeVisible();
        await expect(page.locator('table tbody').getByText(fixture.orderNo, { exact: true })).toBeVisible();
      });

      await test.step('确认冻结后记录数据库成员和总额', async () => {
        await page.getByRole('button', { name: '确认账单', exact: true }).click();
        await expect(page.locator('[data-slot="badge"]').filter({ hasText: /^已确认·待收$/ })).toBeVisible();
        const state = await readBill(fixture.agentUserId, fixture.period);
        expect(state.bill.status).toBe('CONFIRMED');
        expect(state.bill.confirmedAt).not.toBeNull();
        expect(state.bill.totalAmount).toBe('5000.00');
        expect(state.receipts).toHaveLength(0);
      });
      const frozen = await readBill(fixture.agentUserId, fixture.period);

      await test.step('非法客户端金额仍被拒绝，返回中文且没有收款', async () => {
        await page.getByLabel('收款方式', { exact: true }).fill('银行转账');
        const form = page.locator('form').filter({ has: page.getByRole('button', { name: '标记已收', exact: true }) });
        // Exercise the real action protocol with a tampered business field.
        await form.evaluate((element) => {
          const input = document.createElement('input');
          input.type = 'hidden'; input.name = 'amount'; input.value = '0.01';
          element.appendChild(input);
        });
        await form.getByRole('button', { name: '标记已收', exact: true }).click({ timeout: 10_000 });
        await expect(form.getByText('提交内容包含页面不支持的字段，请刷新后重试', { exact: true })).toBeVisible();
        const state = await readBill(fixture.agentUserId, fixture.period);
        expect(state.bill.status).toBe('CONFIRMED');
        expect(state.receipts).toHaveLength(0);
        expect(state.items).toEqual(frozen.items);
        await page.reload();
      });

      await test.step('整单收款并重放同一真实请求，只保留一张回执', async () => {
        await page.getByLabel('收款方式', { exact: true }).fill('银行转账');
        const referenceNo = `E2E-${uniqueSuffix()}`;
        await page.getByLabel('流水号', { exact: true }).fill(referenceNo);
        const requestPromise = page.waitForRequest((request) => request.method() === 'POST' && new URL(request.url()).pathname === `/owner/agent-bills/${frozen.bill.id}`);
        await page.getByRole('button', { name: '标记已收', exact: true }).click();
        const receiptRequest = await requestPromise;
        await expect(page.locator('[data-slot="badge"]').filter({ hasText: /^已收$/ })).toBeVisible();
        const receiptSection = page.locator('section').filter({ has: page.getByRole('heading', { name: '收款记录', exact: true }) });
        await expect(receiptSection).toContainText('5,000.00');
        await expect(receiptSection).toContainText(referenceNo);
        const paid = await readBill(fixture.agentUserId, fixture.period);
        expect(paid.receipts).toHaveLength(1);
        expect(paid.receipts[0]).toMatchObject({ amount: '5000.00', referenceNo });
        expect(paid.items).toEqual(frozen.items);
        expect(paid.bill.status).toBe('PAID');
        expect(paid.bill.paidAt).not.toBeNull();
        const replay = await page.request.fetch(receiptRequest);
        expect(replay.status()).toBe(200);
        await replay.dispose();
        expect(await readBill(fixture.agentUserId, fixture.period)).toEqual(paid);
        await page.reload();
        await expect(page.getByRole('button', { name: '标记已收', exact: true })).toHaveCount(0);
      });

      await test.step('记录负项通过同一协议，不重写已收金额和历史成员', async () => {
        await page.getByRole('link', { name: '录入抵扣或补收', exact: true }).click();
        await page.getByLabel(/^抵扣金额/).fill('10.00');
        await page.getByLabel('原因', { exact: true }).fill('质量调整');
        await page.getByRole('button', { name: '录入抵扣', exact: true }).click();
        await expect(page.getByText('抵扣已记录，待计入后续账单', { exact: true })).toBeVisible();
        const state = await readBill(fixture.agentUserId, fixture.period);
        expect(state.credits).toHaveLength(1);
        expect(state.credits[0]).toMatchObject({ requestedAmount: '-10.00', reason: '质量调整' });
        expect(state.items).toEqual(frozen.items);
        expect(state.bill.totalAmount).toBe('5000.00');
        expect(state.receipts[0]).toMatchObject({ amount: '5000.00' });
      });

      await test.step('历史入口保持归档且没有财务写入表单', async () => {
        await page.goto('/owner/bills/archive');
        await expect(page.getByRole('heading', { name: '历史账单归档', exact: true })).toBeVisible();
        await expect(page.getByRole('button', { name: /生成月账单|发单|录入收款|录入付款/u })).toHaveCount(0);
        await expect(page.locator('input[name="amount"]')).toHaveCount(0);
      });
      expect(pageErrors).toEqual([]);
    });
  });
}

async function checkMenuReady(page: Page) {
  // Base UI 在客户端同步菜单状态后才为按钮设置 aria-expanded。
  const trigger = page.locator('button[aria-label^="用户菜单"]');
  await expect(trigger).toHaveAttribute('aria-expanded', 'false');
  await trigger.click();
  await expect(page.getByRole('menu')).toBeVisible();
  await page.keyboard.press('Escape');
}

async function checkCreditBeforeHydration(page: Page) {
  const slow = await page.context().newPage();
  const scripts = /\/_next\/static\/.*\.js(?:\?|$)/;
  let blocked = 0;
  let resume!: () => void;
  const ready = new Promise<void>(resolve => { resume = resolve; });
  await slow.route(scripts, async route => {
    blocked++;
    await ready;
    await route.continue();
  });
  try {
    await slow.goto(page.url(), { waitUntil: 'commit' });
    const surcharge = slow.getByRole('radio', { name: /^补收/ });
    const amount = slow.locator('input[name="amount"]');
    const reason = slow.getByLabel('原因', { exact: true });
    await surcharge.check();
    await amount.fill('10.001');
    await reason.fill('脚本加载前填写');
    expect(blocked).toBeGreaterThan(0);
    resume();
    await slow.waitForLoadState('load');
    await checkMenuReady(slow);
    await expect(surcharge).toBeChecked();
    await expect(amount).toHaveValue('10.001');
    await expect(reason).toHaveValue('脚本加载前填写');
    await slow.getByRole('button', { name: '录入补收' }).click();
    await expect(slow.getByRole('alert').filter({ hasText: /金额无效/ })).toBeVisible();
    await expect(amount).toHaveValue('10.001');
    await expect(reason).toHaveValue('脚本加载前填写');
  } finally {
    resume();
    await slow.close();
  }
}

test('跨月部分抵扣分别显示草稿暂计和待抵扣金额，刷新草稿保留同一笔调整', async ({ page }) => {
  test.setTimeout(180_000);
  requireIsolatedDatabase();
  const pageErrors: string[] = [];
  page.on('pageerror', error => pageErrors.push(error.message));
  const later = midPreviousShanghaiMonth();
  const earlier = new Date(later);
  earlier.setUTCMonth(earlier.getUTCMonth() - 1);
  const fixture = await seedSettledExternalSalesOrder({
    customerRef: `e2e-partial-${uniqueSuffix()}`, settledFee: '100.00', settledAt: earlier,
  });
  const period = later.toISOString().slice(0, 7);
  await withDb(async db => {
    await db.query(`INSERT INTO "Order" (
      id, "orderNo", "submitterId", "submitterRole", "createdById", "settlementType", "billingMode", status,
      "processingAmount", "totalAmount", "confirmedFee", "settledFee", "settledAt", "settlementContractVersion",
      "pricingStatus", "pricingConfirmedAt", "pricingConfirmedById", "submittedAt", "shippedAt", "updatedAt"
    ) SELECT id || '-later', "orderNo" || '-later', "submitterId", "submitterRole", "createdById",
      "settlementType", "billingMode", status, 15, 15, 15, 15, $2::timestamptz, 2,
      "pricingStatus", $2::timestamptz, "pricingConfirmedById", $2::timestamptz, $2::timestamptz, NOW()
      FROM "Order" WHERE id = $1`, [fixture.orderId, later.toISOString()]);
  });

  await login(page, { from: '/owner/agent-bills', username: E2E_USERS.owner.username, password: E2E_PASSWORD });
  await generateDraft(page, fixture.period);
  await generateDraft(page, period);
  const original = await readBill(fixture.agentUserId, fixture.period);
  await page.goto(`/owner/agent-bills/${original.bill.id}`);
  await page.getByRole('button', { name: '确认账单', exact: true }).click();
  await page.getByRole('link', { name: '录入抵扣或补收', exact: true }).click();
  await page.setViewportSize({ width: 390, height: 844 });
  const credit = page.getByRole('radio', { name: /^抵扣/ });
  await expect(credit).toBeChecked();
  await checkCreditBeforeHydration(page);
  await credit.focus();
  await page.keyboard.press('ArrowRight');
  await expect(page.getByRole('radio', { name: /^补收/ })).toBeChecked();
  await page.keyboard.press('ArrowLeft');
  await expect(credit).toBeChecked();
  await page.getByLabel(/^抵扣金额/).fill('100.00');
  const reason = page.getByLabel('原因', { exact: true });
  await page.keyboard.press('Tab');
  await expect(reason).toBeFocused();
  await reason.fill('复核后抵扣');
  const submit = page.getByRole('button', { name: '录入抵扣', exact: true });
  await submit.hover();
  await page.keyboard.press('Tab');
  await expect(submit).toBeFocused();
  await page.keyboard.press('Shift+Tab');
  await expect(reason).toBeFocused();
  await page.keyboard.press('Tab');
  const pause = Promise.withResolvers<void>();
  await page.route('**/credits/**/new*', async route => {
    if (route.request().method() === 'POST') await pause.promise;
    await route.continue();
  });
  try {
    await page.keyboard.press('Space');
    await expect(page.getByRole('button', { name: '正在记录…' })).toBeDisabled();
  } finally {
    pause.resolve();
  }
  const message = page.getByRole('status').filter({ hasText: '抵扣已记录。草稿暂计 ¥ 15.00，待抵扣 ¥ 85.00。余额将计入后续账单，无需再次录入。' });
  await expect(message).toBeVisible();
  expect(await message.textContent()).toContain('¥\u00a085.00');
  await expect(page.locator('dl > div').filter({ hasText: '本工单可新增的抵扣金额' }).locator('dd')).toHaveText('¥ 0.00');
  await expect(page.getByText('该工单已无可抵扣金额，只能录补收。')).toBeVisible();
  await expect(credit).toBeDisabled();
  await expect(page.getByRole('radio', { name: /^补收/ })).toBeChecked();
  const info = test.info();
  for (const theme of ['light', 'dark'] as const) {
    await selectBillTheme(page, theme);
    for (const [width, height] of [[320, 568], [375, 667], [390, 844], [393, 852], [430, 932], [768, 1024], [1024, 768], [1280, 800], [1920, 1080]]) {
      const viewport = { width, height };
      await page.setViewportSize(viewport);
      await message.scrollIntoViewIfNeeded();
      await waitForBillPaint(page);
      await expect(message).toBeInViewport();
      expect(await message.evaluate(node => node.scrollWidth <= node.clientWidth + 1)).toBe(true);
      expect(await message.evaluate(node => {
        const text = node.firstChild;
        if (!(text instanceof Text)) return false;
        return ['¥\u00a015.00', '¥\u00a085.00'].every(amount => {
          const start = text.data.indexOf(amount);
          if (start < 0) return false;
          const range = document.createRange();
          range.setStart(text, start);
          range.setEnd(text, start + amount.length);
          return new Set(Array.from(range.getClientRects(), rect => Math.round(rect.top))).size === 1;
        });
      })).toBe(true);
      await expectViewportGate(page, {
        ...info, project: { ...info.project, use: { ...info.project.use, viewport } },
      });
      if (width === 320 || width === 1280) {
        expect((await new AxeBuilder({ page }).include('#admin-main').analyze()).violations).toEqual([]);
        await page.evaluate(() => window.scrollTo(0, 0));
        await waitForBillPaint(page);
        await page.screenshot({ path: info.outputPath(`partial-credit-${width}-${theme}.png`), fullPage: true, animations: 'disabled' });
      }
    }
  }
  await page.evaluate(() => { document.documentElement.style.zoom = '2'; });
  await expect(message).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1)).toBe(true);
  await page.evaluate(() => { document.documentElement.style.zoom = ''; });
  expect(pageErrors).toEqual([]);
  await page.goto('/owner/agent-bills');
  await generateDraft(page, period);
  const refreshed = await readBill(fixture.agentUserId, period);
  expect(refreshed.bill).toMatchObject({ status: 'DRAFT', totalAmount: '0.00' });
  expect((await readBill(fixture.agentUserId, fixture.period)).credits).toMatchObject([{ requestedAmount: '-100.00' }]);
  await withDb(async db => {
    const result = await db.query('SELECT amount::text FROM "AgentMonthlyBillAdjustment" WHERE "billId"=$1', [refreshed.bill.id]);
    expect(result.rows).toEqual([{ amount: '-15.00' }]);
  });
});

test('确认时才发现工单明细变化，先更新草稿，复核后才能确认', async ({ page }) => {
  requireIsolatedDatabase();
  const fixture = await seedSettledExternalSalesOrder({
    customerRef: `bill-review-${uniqueSuffix()}`, settledFee: '100.00', settledAt: midPreviousShanghaiMonth(),
  });
  await login(page, { from: '/owner/agent-bills', username: E2E_USERS.owner.username, password: E2E_PASSWORD });
  await generateDraft(page, fixture.period);
  const read = () => readBill(fixture.agentUserId, fixture.period);
  const { bill } = await read();
  await page.goto(`/owner/agent-bills/${bill.id}`);
  const confirm = page.getByRole('button', { name: '确认账单', exact: true });
  await expect(confirm).toBeVisible();
  const previous = await page.context().newPage();
  await previous.goto(page.url());
  const previousConfirm = previous.getByRole('button', { name: '确认账单', exact: true });
  await expect(previousConfirm).toBeVisible();
  await withDb(db => db.query('UPDATE "Order" SET "customName"=$1 WHERE id=$2', ['复核后的名称', fixture.orderId]));
  await confirm.click();
  await expect(page.getByRole('alert').filter({ hasText: /账单内容已更新/ })).toBeVisible();
  expect(await read()).toMatchObject({
    bill: { status: 'DRAFT', confirmedAt: null, totalAmount: '100.00' },
    items: [{ settlementDetailSnapshot: { orderName: '复核后的名称' } }], receipts: [],
  });
  await confirm.click();
  await expect(page.getByRole('button', { name: '标记已收' })).toBeVisible();
  const frozen = await read();
  expect(frozen.bill.status).toBe('CONFIRMED');
  await previousConfirm.click();
  await expect(previous.getByRole('alert').filter({ hasText: /账单已确认，内容与当前页面不同/ })).toBeVisible();
  await expect(previousConfirm).toHaveCount(0);
  expect(await read()).toEqual(frozen);
  await previous.close();
});

test('账单脚本仍在加载时原生提交能结束并显示生成结果', async ({ browser, page, baseURL }) => {
  requireIsolatedDatabase();
  const fixture = await seedSettledExternalSalesOrder({
    customerRef: `e2e-agent-bill-slow-${uniqueSuffix()}`,
    settledFee: '25.00',
    settledAt: midPreviousShanghaiMonth(),
  });
  await login(page, { username: E2E_USERS.owner!.username, password: E2E_PASSWORD });
  const context = await browser.newContext({ baseURL, storageState: await page.context().storageState() });
  const slowPage = await context.newPage();
  let blockedScripts = 0;
  const pendingScripts: Array<() => Promise<void>> = [];
  await slowPage.route(/\/_next\/static\/.*\.js(?:\?|$)/, (route) => {
    blockedScripts += 1;
    pendingScripts.push(() => route.continue());
  });
  try {
    await slowPage.goto('/owner/agent-bills', { waitUntil: 'commit' });
    await expect(slowPage.getByRole('button', { name: '生成或更新草稿', exact: true })).toBeVisible();
    await expect.poll(() => blockedScripts).toBeGreaterThan(0);
    await generateDraft(slowPage, fixture.period, true);
    const state = await readBill(fixture.agentUserId, fixture.period);
    expect(state.bill.status).toBe('DRAFT');
    expect(state.bill.totalAmount).toBe('25.00');
  } finally {
    // Controlled network release, not a timing sleep. The result above must be
    // visible before any intercepted application script is allowed to finish.
    await slowPage.unrouteAll({ behavior: 'ignoreErrors' });
    await Promise.allSettled(pendingScripts.map((release) => release()));
    await context.close();
  }
});


test('一位销售当月合计超出账单上限时，页面指出该销售，其他销售照常生成', async ({ page }) => {
  test.setTimeout(90_000);
  requireIsolatedDatabase();
  // 独占较早的账期，避免超限工单影响其他用例的生成结果。
  const settledAt = new Date('2019-03-15T04:00:00.000Z');
  const [over, extra, normal] = [
    await seedSettledExternalSalesOrder({ customerRef: `limit-a-${uniqueSuffix()}`, settledFee: '5000000000.00', settledAt }),
    await seedSettledExternalSalesOrder({ customerRef: `limit-b-${uniqueSuffix()}`, settledFee: '5000000000.00', settledAt }),
    await seedSettledExternalSalesOrder({ customerRef: `limit-c-${uniqueSuffix()}`, settledFee: '10.00', settledAt }),
  ];
  const restore = () => withDb((db) => db.query(
    'UPDATE "Order" SET "processingAmount"=1, "totalAmount"=1, "confirmedFee"=1, "settledFee"=1 WHERE id=ANY($1::text[])', [[over.orderId, extra.orderId]],
  ));
  const billsOf = (agentUserId: string) => withDb(async (db) => (await db.query<{ total: string }>(
    'SELECT "totalAmount"::text AS total FROM "AgentMonthlyBill" WHERE "agentUserId"=$1 AND period=$2', [agentUserId, over.period],
  )).rows.map((row) => row.total));
  try {
    await withDb((db) => db.query('UPDATE "Order" SET "submitterId"=$1, "createdById"=$1 WHERE id=$2', [over.agentUserId, extra.orderId]));
    await login(page, { from: '/owner/agent-bills', username: E2E_USERS.owner.username, password: E2E_PASSWORD });
    await page.getByLabel('结算发生月', { exact: true }).fill(over.period);
    await page.getByRole('button', { name: '生成或更新草稿', exact: true }).click();
    await expect(page.getByRole('main').getByRole('alert')).toContainText(
      `销售 ${over.agentDisplayName}：工单合计 ¥ 10,000,000,000.00 超出账单金额上限 ¥ 9,999,999,999.99，请核对工单结算金额`,
    );
    expect(await billsOf(normal.agentUserId)).toEqual(['10.00']);
    expect(await billsOf(over.agentUserId)).toEqual([]);
  } finally {
    await restore();
  }
  await generateDraft(page, over.period);
  expect(await billsOf(over.agentUserId)).toEqual(['2.00']);
});

async function checkDraftExport(page: Page, billId: string, orderId: string, period: string, agentUserId: string) {
  // 只在这张未确认的测试草稿中模拟缺少结算明细的历史记录。
  await withDb(async db => {
    const updated = await db.query(`UPDATE "AgentMonthlyBillItem" SET "settlementDetailSnapshot" = NULL
      WHERE "billId"=$1 AND "orderId"=$2`, [billId, orderId + '-1']);
    expect(updated.rowCount).toBe(1);
  });
  await page.goto(`/owner/agent-bills?period=${period}&agentUserId=${agentUserId}`);
  const submit = page.getByRole('button', { name: '导出当前结果（1 张）', exact: true });
  const key = await page.locator('form').filter({ has: submit }).locator('input[name="requestKey"]').inputValue();
  await submit.click();
  await expect(page.getByText('导出已生成。', { exact: true })).toBeVisible({ timeout: 30_000 });
  const result = await withDb(async db => (await db.query(`
    SELECT e.id, e.status, e."rowCounts", e."matchedBillCount", e."byteSize", s.payload->'bill' AS bill,
      s.payload->'items'->1 AS legacy, s.payload->'items'->2000 AS last
    FROM "AgentMonthlyBillExport" e JOIN "AgentMonthlyBillExportSnapshot" s ON s."exportId"=e.id
    WHERE e."requestKey"=$1 AND s."billId"=$2`, [key, billId])).rows[0]);
  expect(result).toMatchObject({
    status: 'READY', matchedBillCount: 1, rowCounts: { 工单明细: 2001, 月账单: 1 },
    bill: { status: 'DRAFT', totalAmount: '2001.00', orderCount: 2001 },
    legacy: { orderNameAtSettlement: false, orderNameSnapshot: '包装批次1', settledFeeSnapshot: '1.00' },
    last: { orderNameAtSettlement: true, orderNameSnapshot: '包装批次2000', settledAtSnapshot: '2017-09-12T01:33:20.000Z' },
  });
  const file = await page.request.get(`/api/owner/agent-bills/exports/${result.id}`);
  expect(file.status()).toBe(200);
  expect(file.headers()['content-disposition']).toContain('.xlsx');
  // Next.js 16.4 的流式响应会移除 Content-Length，按生成时记录的字节数和工作簿内容核对。
  const bytes = await file.body();
  expect(bytes.byteLength).toBe(Number(result.byteSize));
  const sheets = readWorkbookSheets(bytes);
  expect(sheets['月账单']).toHaveLength(1);
  expect(sheets['工单明细']).toHaveLength(2001);
  expect(sheets['工单明细'][1]).toMatchObject({ 工单名称: '包装批次1', 名称依据: '导出时名称' });
  expect(sheets['工单明细'][2000]).toMatchObject({ 工单名称: '包装批次2000', 名称依据: '出账时名称' });
  await generateDraft(page, period);
}

test('账单跨批次导出与整张草稿确认，销售按结算时名称搜索和导出', async ({ page, browser, baseURL }) => {
  test.setTimeout(120_000);
  requireIsolatedDatabase();
  const fixture = await seedSettledExternalSalesOrder({
    customerRef: `bill-batch-${uniqueSuffix()}`, settledFee: '1.00', settledAt: new Date('2017-09-12T01:00:00Z'),
  });
  await withDb(async db => {
    await db.query(`
      INSERT INTO "Order" (
        id, "orderNo", "customName", "submitterId", "submitterRole", "createdById",
        "settlementType", "billingMode", status, "processingAmount", "totalAmount", "confirmedFee",
        "settledFee", "settledAt", "settlementContractVersion", "pricingStatus", "pricingConfirmedAt",
        "pricingConfirmedById", "submittedAt", "shippedAt", "updatedAt"
      )
      SELECT id || '-' || n, "orderNo" || '-' || n, '包装批次' || n, "submitterId", "submitterRole", "createdById",
        "settlementType", "billingMode", status, "processingAmount", "totalAmount", "confirmedFee",
        "settledFee", "settledAt" + n * interval '1 second', "settlementContractVersion",
        "pricingStatus", "pricingConfirmedAt", "pricingConfirmedById", "submittedAt", "shippedAt", "updatedAt"
      FROM "Order" CROSS JOIN generate_series(1,2000) AS n WHERE id=$1`, [fixture.orderId]);
  });
  await login(page, { username: E2E_USERS.owner.username, password: E2E_PASSWORD, from: '/owner/agent-bills' });
  await generateDraft(page, fixture.period);
  const { bill } = await readBill(fixture.agentUserId, fixture.period);
  await checkDraftExport(page, bill.id, fixture.orderId, fixture.period, fixture.agentUserId);
  await page.goto(`/owner/agent-bills/${bill.id}?page=999`);
  await expect(page.getByText('2001 单', { exact: true })).toBeVisible();
  await expect(page.locator('table tbody tr')).toHaveCount(21);
  await expect(page.getByText('包装批次2000', { exact: true })).toBeVisible();
  await page.getByLabel('查找账单内工单').fill('包装批次2000');
  await page.locator('#agent-bill-item-search').getByRole('button', { name: '搜索' }).click();
  await expect(page.getByText('匹配 1 / 2001 单', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: '确认账单', exact: true }).click();
  await expect(page.getByRole('button', { name: '标记已收', exact: true })).toBeVisible();
  const confirmed = await readBill(fixture.agentUserId, fixture.period);
  expect(confirmed.bill).toMatchObject({ status: 'CONFIRMED', totalAmount: '2001.00' });
  expect(confirmed.items).toHaveLength(2001);
  await withDb(async db => {
    await db.query('UPDATE "Order" SET "customName"=$1 WHERE id=$2', ['另一个名称', fixture.orderId + '-2000']);
  });
  const sales = await browser.newContext({ baseURL });
  try {
    const view = await sales.newPage();
    const from = `/sales/bills/${bill.id}?page=67`;
    await login(view, { username: fixture.agentUsername, password: E2E_PASSWORD, from });
    await expect(view.getByText('包装批次2000', { exact: true })).toBeVisible();
    await view.getByLabel('查找账单内工单').fill('包装批次2000');
    await view.locator('#bill-item-search').getByRole('button', { name: '搜索' }).click();
    await expect(view.getByText('匹配 1 / 2001 单', { exact: true })).toBeVisible();
    const csv = await sales.request.get(`/api/sales/bills/${bill.id}/export`, { params: { q: '包装批次2000' } });
    expect(csv.ok()).toBe(true);
    const content = await csv.text();
    expect(content.split('"工单",')).toHaveLength(2);
    expect(content).toContain('包装批次2000');
    expect(content).not.toContain('另一个名称');
  } finally {
    await sales.close();
  }
});

test('取消结算保留独立费用依据，待报价附加费不阻塞生成和冻结', async ({ page }) => {
  test.setTimeout(90_000);
  requireIsolatedDatabase();
  const fixture = await seedSettledExternalSalesOrder({ customerRef: `cancel-bill-${uniqueSuffix()}`, settledFee: '100.00', settledAt: midPreviousShanghaiMonth() });
  await withDb(async db => {
    await db.query(`UPDATE "Order" SET status='CANCELLED', "customName"='取消时名称', "settledFee"=12.34 WHERE id=$1`, [fixture.orderId]);
    await db.query(`UPDATE "OrderCustomerCharge" SET status='PENDING_AMOUNT', amount=NULL, "finalizedAt"=NULL, "finalizedById"=NULL WHERE "orderId"=$1`, [fixture.orderId]);
  });
  await login(page, { from: `/owner/agent-bills?period=${fixture.period}&agentUserId=${fixture.agentUserId}`, username: E2E_USERS.owner.username, password: E2E_PASSWORD });
  await generateDraft(page, fixture.period);
  const draft = await readBill(fixture.agentUserId, fixture.period);
  expect(draft.bill.totalAmount).toBe('12.34');
  expect(draft.items).toHaveLength(1);
  expect(draft.items[0].settlementDetailSnapshot).toEqual({ schemaVersion: 2, kind: 'CANCELLATION', orderName: '取消时名称', settlementAmount: '12.34' });
  await page.goto(`/owner/agent-bills/${draft.bill.id}`);
  await page.getByRole('button', { name: '确认账单', exact: true }).click();
  await expect(page.getByRole('button', { name: '标记已收', exact: true })).toBeVisible();
  expect((await readBill(fixture.agentUserId, fixture.period)).bill.status).toBe('CONFIRMED');
  await withDb(async db => {
    await db.query(`UPDATE "Order" SET "customName"='之后名称' WHERE id=$1`, [fixture.orderId]);
    await expect(db.query(`UPDATE "AgentMonthlyBillItem" SET "settlementDetailSnapshot"=NULL WHERE "billId"=$1`, [draft.bill.id])).rejects.toThrow(/immutable|DRAFT/);
  });
  await page.reload();
  await expect(page.getByText('取消时名称', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: `查看 ${fixture.orderNo} 明细`, exact: true }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByText('取消结算金额', { exact: true })).toBeVisible();
  await expect(dialog.getByText('加工费', { exact: true })).toHaveCount(0);
});

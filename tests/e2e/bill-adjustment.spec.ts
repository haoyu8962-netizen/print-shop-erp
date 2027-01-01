import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { agentPeriodLockKey } from '../../lib/agent-monthly-billing/locks';
import { expectViewportGate } from '../visual/ui-gates';
import { selectBillTheme } from './_bill-ui';
import {
  login,
  midPreviousShanghaiMonth,
  seedSettledExternalSalesOrder,
  uniqueSuffix,
  withDb,
  E2E_PASSWORD,
  E2E_USERS,
} from './_helpers';

test.use({ actionTimeout: 15_000 });

// 每个用例使用独立销售账号；已确认账单与调整记录不可删除，只在独立测试库中追加。
async function generateBill(page: Page, agentUserId: string, period: string): Promise<string> {
  await page.goto(`/owner/agent-bills?period=${period}&agentUserId=${agentUserId}`);
  await page.getByLabel('结算发生月', { exact: true }).fill(period);
  await page.getByRole('button', { name: '生成或更新草稿', exact: true }).click();
  await expect(page.getByText(new RegExp(`^${period} 账单：新建 \\d+ 张，更新草稿 \\d+ 张(?:，已确认的 \\d+ 张未改动)?$`))).toBeVisible();
  const rows = await withDb(async (db) => (await db.query<{ id: string }>(
    'SELECT id FROM "AgentMonthlyBill" WHERE "agentUserId"=$1 AND period=$2', [agentUserId, period],
  )).rows);
  expect(rows).toHaveLength(1);
  return rows[0]!.id;
}

/** 来源月账单 100 元已确认，次月草稿 20 元。 */
async function prepareBills(page: Page) {
  expect(process.env.E2E_APPEND_ONLY_DATABASE_ISOLATED).toBe('1');
  const targetDate = midPreviousShanghaiMonth();
  const sourceDate = new Date(targetDate);
  sourceDate.setUTCMonth(sourceDate.getUTCMonth() - 1);
  const source = await seedSettledExternalSalesOrder({ customerRef: `bill-adjustment-${uniqueSuffix()}`, settledFee: '100.00', settledAt: sourceDate });
  const target = await seedSettledExternalSalesOrder({ customerRef: `bill-adjustment-next-${uniqueSuffix()}`, settledFee: '20.00', settledAt: targetDate });
  await withDb(async (db) => {
    await db.query('UPDATE "Order" SET "submitterId"=$1, "createdById"=$1 WHERE id=$2', [source.agentUserId, target.orderId]);
  });
  await login(page, { username: E2E_USERS.owner.username, password: E2E_PASSWORD, from: '/owner/agent-bills' });
  const sourceBillId = await generateBill(page, source.agentUserId, source.period);
  await page.goto(`/owner/agent-bills/${sourceBillId}`);
  await page.getByRole('button', { name: '确认账单', exact: true }).click();
  await expect(page.getByRole('button', { name: '标记已收', exact: true })).toBeVisible();
  const targetBillId = await generateBill(page, source.agentUserId, target.period);
  const itemId = await withDb(async (db) => (await db.query<{ id: string }>(
    'SELECT id FROM "AgentMonthlyBillItem" WHERE "billId"=$1', [sourceBillId],
  )).rows[0]!.id);
  return {
    agentUserId: source.agentUserId, targetPeriod: target.period, targetDate, targetOrderId: target.orderId,
    sourceBillId, targetBillId, itemId,
    entryPath: `/owner/agent-bills/${sourceBillId}/credits/${itemId}/new`,
  };
}

type Bills = Awaited<ReturnType<typeof prepareBills>>;

async function readLedger(bills: Bills) {
  return withDb(async (db) => {
    const credits = await db.query<{ amount: string }>(
      'SELECT "requestedAmount"::text AS amount FROM "AgentMonthlyBillCredit" WHERE "sourceItemId"=$1 ORDER BY "createdAt", id', [bills.itemId]);
    const allocations = await db.query<{ amount: string; billId: string }>(
      `SELECT adjustment.amount::text AS amount, adjustment."billId" FROM "AgentMonthlyBillAdjustment" adjustment
         JOIN "AgentMonthlyBillCredit" credit ON credit.id=adjustment."creditId"
        WHERE credit."sourceItemId"=$1 ORDER BY adjustment."createdAt", adjustment.id`, [bills.itemId]);
    const target = await db.query<{ total: string }>('SELECT "totalAmount"::text AS total FROM "AgentMonthlyBill" WHERE id=$1', [bills.targetBillId]);
    expect(allocations.rows.every((row) => row.billId === bills.targetBillId)).toBe(true);
    return {
      credits: credits.rows.map((row) => row.amount),
      allocations: allocations.rows.map((row) => row.amount),
      targetTotal: target.rows[0]!.total,
    };
  });
}

/** 当前状态在四种宽度、明暗主题下不裁切且符合无障碍检查。 */
async function expectResponsive(page: Page) {
  const desktop = page.viewportSize()!;
  for (const width of [320, 375, 768, 1280]) {
    await page.setViewportSize({ width, height: 900 });
    for (const theme of ['light', 'dark'] as const) {
      await selectBillTheme(page, theme);
      const info = test.info();
      await expectViewportGate(page, {
        ...info, project: { ...info.project, use: { ...info.project.use, viewport: { width, height: 900 } } },
      });
      expect((await new AxeBuilder({ page }).include('#admin-main').analyze()).violations).toEqual([]);
    }
  }
  await page.setViewportSize(desktop);
}

/** 类型选项、按钮与金额标题必须表达同一个方向。 */
async function expectDirection(page: Page, kind: '抵扣' | '补收') {
  const other = kind === '抵扣' ? '补收' : '抵扣';
  await expect(page.getByRole('radio', { name: new RegExp(`^${kind}`) })).toBeChecked();
  await expect(page.getByRole('radio', { name: new RegExp(`^${other}`) })).not.toBeChecked();
  await expect(page.getByRole('button', { name: `录入${kind}`, exact: true })).toBeEnabled();
  await expect(amountInput(page, kind)).toBeVisible();
}

/** 按当前显示的金额标题定位。 */
function amountInput(page: Page, kind: '抵扣' | '补收') {
  return page.getByRole('textbox', { name: new RegExp(`^${kind}金额`) });
}

async function submitInvalidAmount(page: Page, kind: '抵扣' | '补收') {
  await amountInput(page, kind).fill('10.001');
  await page.getByLabel('原因', { exact: true }).fill('核对后调整');
  await page.getByRole('button', { name: `录入${kind}`, exact: true }).click();
  await expect(page.getByText('金额无效，请填写最多两位小数的正数', { exact: true })).toBeVisible();
}

/** 页面脚本暂不返回：内容已显示并可填写，但尚未由脚本接管。 */
async function holdScripts(page: Page) {
  const held: Array<() => Promise<void>> = [];
  let holding = true;
  await page.route(/\/_next\/static\/.*\.js(?:\?|$)/, async (route) => {
    if (holding) await new Promise<void>((resolve) => { held.push(async () => resolve()); });
    await route.continue().catch(() => undefined);
  });
  return {
    count: () => held.length,
    release: async () => {
      holding = false;
      await Promise.all(held.splice(0).map((resume) => resume()));
    },
  };
}

/** 等待录入表单由脚本接管；React 接管后会在元素上记录属性引用。 */
async function waitForFormReady(page: Page) {
  await expect.poll(() => page.locator('input[name="reason"]').evaluate(
    (input) => Object.keys(input).some((key) => key.startsWith('__reactProps$')),
  ), { timeout: 30_000 }).toBe(true);
}

async function fillSurcharge(page: Page) {
  await page.getByText('补收（少收了，追加应收）', { exact: true }).click();
  await amountInput(page, '补收').fill('10.00');
  await page.getByLabel('原因', { exact: true }).fill('少收快递费');
}

/** 分摊事务等待次月锁直到超过 20 秒上限；之后放行时它已过期，只会失败。 */
async function waitForExpiredAllocation() {
  await expect.poll(() => withDb(async (db) => (await db.query<{ expired: boolean }>(
    `SELECT EXISTS (
       SELECT 1 FROM pg_stat_activity
        WHERE datname=current_database() AND wait_event='advisory'
          AND clock_timestamp() - xact_start > INTERVAL '21 seconds'
     ) AS expired`,
  )).rows[0]!.expired), { timeout: 40_000, intervals: [1_000] }).toBe(true);
}

/** 另一连接占用次月账单，补收保存后在计入次月时超时；占用期间执行 during。 */
async function submitSurchargeWithAllocationTimeout(page: Page, bills: Bills, during: () => Promise<void> = async () => {}) {
  await fillSurcharge(page);
  await withDb(async (db) => {
    await db.query('BEGIN');
    await db.query('SELECT pg_advisory_xact_lock(hashtext($1))', [agentPeriodLockKey(bills.agentUserId, bills.targetPeriod)]);
    await page.getByRole('button', { name: '录入补收', exact: true }).click();
    await waitForExpiredAllocation();
    expect(await readLedger(bills)).toEqual({ credits: ['10.00'], allocations: [], targetTotal: '20.00' });
    await during();
    await db.query('ROLLBACK');
  });
}

/** 页面只提供继续计入，不提供重新录入。 */
async function expectUnfinishedSurcharge(page: Page) {
  const unfinished = page.getByRole('form', { name: '已保存，尚未计入后续账单', exact: true });
  await expect(unfinished).toContainText('补收 ¥ 10.00');
  await expect(unfinished).toContainText('少收快递费');
  await expect(page.getByRole('button', { name: /^录入/ })).toHaveCount(0);
  await expect(page.locator('input[name="amount"]')).toHaveCount(0);
}

test('补收已保存而计入次月超时，在原页继续计入只记一次，之后仍可登记独立的同额补收', async ({ page }) => {
  test.setTimeout(180_000);
  const pageErrors: string[] = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));
  const bills = await prepareBills(page);
  await page.goto(bills.entryPath);
  await submitSurchargeWithAllocationTimeout(page, bills);

  await expectUnfinishedSurcharge(page);
  await expect(page.getByText('补收已保存，无需重新录入；计入后续账单未完成，请重试计入', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: '计入后续账单', exact: true }).click();
  await expect(page.getByRole('status')).toHaveText('补收已记录。草稿暂计 ¥ 10.00。');
  const once = { credits: ['10.00'], allocations: ['10.00'], targetTotal: '30.00' };
  expect(await readLedger(bills)).toEqual(once);

  // 恢复后的录入表单不保留上一笔内容；金额和原因相同的另一笔仍能单独登记。
  await expectDirection(page, '抵扣');
  await expect(amountInput(page, '抵扣')).toHaveValue('');
  await expect(page.getByLabel('原因', { exact: true })).toHaveValue('');
  await fillSurcharge(page);
  await page.getByRole('button', { name: '录入补收', exact: true }).click();
  await expect.poll(() => readLedger(bills)).toEqual({ credits: ['10.00', '10.00'], allocations: ['10.00', '10.00'], targetTotal: '40.00' });
  await expect(page.getByRole('status')).toHaveText('补收已记录。草稿暂计 ¥ 10.00。');
  await expect(page.getByRole('listitem').filter({ hasText: '少收快递费' })).toHaveCount(2);
  expect(pageErrors).toEqual([]);
});

test('补收已保存而计入次月超时，重新打开表单或使用旧页面都不会重复记账', async ({ page, context }) => {
  test.setTimeout(240_000);
  const bills = await prepareBills(page);
  const stalePage = await context.newPage();
  await stalePage.goto(bills.entryPath);
  await fillSurcharge(stalePage);
  await page.goto(bills.entryPath);
  await submitSurchargeWithAllocationTimeout(page, bills, async () => {
    // 尚未返回结果时离开并重新打开，同样能看到已保存的补收。
    await page.goto(`/owner/agent-bills/${bills.sourceBillId}`);
    await page.getByRole('link', { name: '录入抵扣或补收', exact: true }).click();
    await expectUnfinishedSurcharge(page);
  });

  await stalePage.getByRole('button', { name: '录入补收', exact: true }).click();
  await expect(stalePage.getByText('该工单有一笔补收已保存，尚未计入后续账单，请刷新页面完成计入后再录入', { exact: true })).toBeVisible();
  expect((await readLedger(bills)).credits).toEqual(['10.00']);

  await page.reload();
  await expectUnfinishedSurcharge(page);
  await expectResponsive(page);
  await page.getByRole('button', { name: '计入后续账单', exact: true }).click();
  await expect(page.getByRole('status')).toHaveText('补收已记录。草稿暂计 ¥ 10.00。');
  const once = { credits: ['10.00'], allocations: ['10.00'], targetTotal: '30.00' };
  expect(await readLedger(bills)).toEqual(once);

  // 重新打开后提供录入，并列出已登记的补收供核对。
  await page.goto(bills.entryPath);
  await expectDirection(page, '抵扣');
  await expect(page.getByRole('listitem').filter({ hasText: '少收快递费' })).toContainText('补收 ¥ 10.00');
  expect(await readLedger(bills)).toEqual(once);
});

test('补收已计入但结果未返回，原页保留输入，再次提交仍只记一笔', async ({ page }) => {
  test.setTimeout(120_000);
  const bills = await prepareBills(page);
  await page.goto(bills.entryPath);
  await fillSurcharge(page);
  await page.route(`**${bills.entryPath}`, async (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    await route.fetch();
    await route.abort('connectionreset');
  });
  const once = { credits: ['10.00'], allocations: ['10.00'], targetTotal: '30.00' };
  await page.getByRole('button', { name: '录入补收', exact: true }).click();
  await expect(page.getByRole('alert').filter({ hasText: '没有收到处理结果，内容已保留' })).toBeVisible();
  await expectDirection(page, '补收');
  await expect(amountInput(page, '补收')).toHaveValue('10.00');
  await expect(page.getByLabel('原因', { exact: true })).toHaveValue('少收快递费');
  expect(await readLedger(bills)).toEqual(once);

  await page.unroute(`**${bills.entryPath}`);
  await page.getByRole('button', { name: '录入补收', exact: true }).click();
  await expect(page.getByRole('listitem').filter({ hasText: '少收快递费' })).toHaveCount(1);
  await expect(page.getByRole('listitem').filter({ hasText: '少收快递费' })).toContainText('补收 ¥ 10.00');
  await expectDirection(page, '抵扣');
  expect(await readLedger(bills)).toEqual(once);
});

test('补收金额校验失败后重填，仍按补收计入次月账单', async ({ page }) => {
  test.setTimeout(120_000);
  const pageErrors: string[] = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));
  const bills = await prepareBills(page);
  await page.goto(bills.entryPath);
  await page.getByText('补收（少收了，追加应收）', { exact: true }).click();
  await submitInvalidAmount(page, '补收');
  expect(await readLedger(bills)).toEqual({ credits: [], allocations: [], targetTotal: '20.00' });

  await expectDirection(page, '补收');
  await expect(amountInput(page, '补收')).toHaveValue('10.001');
  await expect(page.getByLabel('原因', { exact: true })).toHaveValue('核对后调整');
  await amountInput(page, '补收').fill('10');
  await page.getByRole('button', { name: '录入补收', exact: true }).click();
  await expect(page.getByRole('status')).toHaveText('补收已记录。草稿暂计 ¥ 10.00。');
  expect(await readLedger(bills)).toEqual({ credits: ['10.00'], allocations: ['10.00'], targetTotal: '30.00' });

  // 登记成功后表单回到默认类型并清空，可继续录入下一笔。
  await expectDirection(page, '抵扣');
  await expect(amountInput(page, '抵扣')).toHaveValue('');
  await expect(page.getByLabel('原因', { exact: true })).toHaveValue('');
  expect(pageErrors).toEqual([]);
});

test('脚本就绪前选补收并填写金额，之后继续填写、校验失败再重填，仍按补收计入', async ({ page }) => {
  test.setTimeout(120_000);
  const pageErrors: string[] = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));
  const bills = await prepareBills(page);
  const scripts = await holdScripts(page);
  await page.goto(bills.entryPath, { waitUntil: 'commit' });
  await page.getByText('补收（少收了，追加应收）', { exact: true }).click();
  await page.locator('input[name="amount"]').fill('10.001');
  expect(scripts.count()).toBeGreaterThan(0);
  expect(await page.locator('input[name="reason"]').evaluate((input) => Object.keys(input))).toEqual([]);
  await expectDirection(page, '补收');

  await scripts.release();
  await waitForFormReady(page);
  await expectDirection(page, '补收');
  await page.getByLabel('原因', { exact: true }).fill('少收快递费');
  await expectDirection(page, '补收');
  await expect(amountInput(page, '补收')).toHaveValue('10.001');
  await page.getByRole('button', { name: '录入补收', exact: true }).click();
  await expect(page.getByText('金额无效，请填写最多两位小数的正数', { exact: true })).toBeVisible();
  await expectDirection(page, '补收');
  await expect(amountInput(page, '补收')).toHaveValue('10.001');
  await expect(page.getByLabel('原因', { exact: true })).toHaveValue('少收快递费');
  expect(await readLedger(bills)).toEqual({ credits: [], allocations: [], targetTotal: '20.00' });

  await amountInput(page, '补收').fill('10');
  await page.getByRole('button', { name: '录入补收', exact: true }).click();
  await expect(page.getByRole('status')).toHaveText('补收已记录。草稿暂计 ¥ 10.00。');
  expect(await readLedger(bills)).toEqual({ credits: ['10.00'], allocations: ['10.00'], targetTotal: '30.00' });
  await expectDirection(page, '抵扣');
  await expect(amountInput(page, '抵扣')).toHaveValue('');
  await expect(page.getByLabel('原因', { exact: true })).toHaveValue('');
  expect(pageErrors).toEqual([]);
});

test('脚本未就绪时提交补收，校验失败保留类型、金额和原因，重填后仍按补收计入', async ({ page }) => {
  test.setTimeout(120_000);
  const bills = await prepareBills(page);
  const scripts = await holdScripts(page);
  await page.goto(bills.entryPath, { waitUntil: 'commit' });
  await page.getByText('补收（少收了，追加应收）', { exact: true }).click();
  await submitInvalidAmount(page, '补收');
  await expectDirection(page, '补收');
  await expect(amountInput(page, '补收')).toHaveValue('10.001');
  await expect(page.getByLabel('原因', { exact: true })).toHaveValue('核对后调整');

  // 结果页由脚本接管后内容不变；只重填金额即可提交。
  await scripts.release();
  await waitForFormReady(page);
  await amountInput(page, '补收').fill('10');
  await expectDirection(page, '补收');
  await expect(page.getByLabel('原因', { exact: true })).toHaveValue('核对后调整');
  await page.getByRole('button', { name: '录入补收', exact: true }).click();
  await expect(page.getByRole('status')).toHaveText('补收已记录。草稿暂计 ¥ 10.00。');
  expect(await readLedger(bills)).toEqual({ credits: ['10.00'], allocations: ['10.00'], targetTotal: '30.00' });
  await expectDirection(page, '抵扣');
  await expect(amountInput(page, '抵扣')).toHaveValue('');
});

test('抵扣金额校验失败后重填，按抵扣计入；抵扣用尽后默认改为补收', async ({ page }) => {
  test.setTimeout(120_000);
  const bills = await prepareBills(page);
  await page.goto(bills.entryPath);
  await submitInvalidAmount(page, '抵扣');
  await expectDirection(page, '抵扣');
  await amountInput(page, '抵扣').fill('10');
  await page.getByRole('button', { name: '录入抵扣', exact: true }).click();
  await expect(page.getByRole('status')).toHaveText('抵扣已记录。草稿暂计 ¥ 10.00。');
  expect(await readLedger(bills)).toEqual({ credits: ['-10.00'], allocations: ['-10.00'], targetTotal: '10.00' });

  // 剩余 90 元全部抵扣后只能补收，表单的默认类型随之改变。
  await expect(amountInput(page, '抵扣')).toHaveAccessibleName(/90\.00/);
  await amountInput(page, '抵扣').fill('90');
  await page.getByLabel('原因', { exact: true }).fill('整单退回');
  await page.getByRole('button', { name: '录入抵扣', exact: true }).click();
  await expect(page.getByText('该工单已无可抵扣金额，只能录补收。', { exact: true })).toBeVisible();
  await expectDirection(page, '补收');
  expect(await readLedger(bills)).toEqual({ credits: ['-10.00', '-90.00'], allocations: ['-10.00', '-10.00'], targetTotal: '0.00' });

  // 默认即为补收时，校验失败后重填同样保持补收。
  await page.reload();
  await submitInvalidAmount(page, '补收');
  await expectDirection(page, '补收');
  await amountInput(page, '补收').fill('10');
  await page.getByRole('button', { name: '录入补收', exact: true }).click();
  await expect(page.getByRole('status')).toHaveText('补收已记录。草稿暂计 ¥ 10.00。');
  const ledger = await readLedger(bills);
  expect(ledger.credits).toEqual(['-10.00', '-90.00', '10.00']);
});

async function readTargetBill(bills: Bills) {
  return withDb(async (db) => (await db.query<{ status: string; total: string; orders: number; receipts: string[] }>(
    `SELECT bill.status::text AS status, bill."totalAmount"::text AS total,
            (SELECT COUNT(*)::int FROM "AgentMonthlyBillItem" WHERE "billId"=bill.id) AS orders,
            ARRAY(SELECT amount::text FROM "AgentMonthlyBillReceipt" WHERE "billId"=bill.id) AS receipts
       FROM "AgentMonthlyBill" bill WHERE id=$1`, [bills.targetBillId],
  )).rows[0]!);
}

const billTotal = (page: Page) => page.getByText('整单金额（未定稿）', { exact: true }).locator('..');

/** 按旧内容确认：账单保持草稿，页面换成当前金额并要求核对。 */
async function expectReviewRequired(page: Page, amount: string) {
  await expect(page.getByRole('main').getByRole('alert')).toHaveText(`账单内容已更新，当前整单金额 ¥ ${amount}，请核对后再次确认`);
  await expect(billTotal(page)).toContainText(amount);
}

test('另一窗口更正结算后，按旧金额确认会要求核对新金额', async ({ page, context }) => {
  test.setTimeout(150_000);
  const pageErrors: string[] = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));
  const bills = await prepareBills(page);
  await page.goto(`/owner/agent-bills/${bills.targetBillId}`);
  await expect(billTotal(page)).toContainText('20.00');

  const other = await context.newPage();
  await other.goto(`/orders/${bills.targetOrderId}`);
  const pricing = other.locator('#detail-pricing-tools');
  if (await pricing.getAttribute('open') === null) await pricing.locator(':scope > summary').click();
  await pricing.locator('summary').filter({ hasText: /^结算更正/ }).click();
  await pricing.getByRole('textbox', { name: /^更正金额/ }).fill('20');
  await pricing.getByRole('button', { name: '更正结算金额', exact: true }).click();
  const dialog = other.getByRole('alertdialog', { name: '更正结算金额' });
  await dialog.getByRole('textbox', { name: '更正原因' }).fill('少收运费');
  await dialog.getByRole('button', { name: '更正结算金额', exact: true }).click();
  await expect.poll(async () => (await readTargetBill(bills)).total).toBe('40.00');

  await page.getByRole('button', { name: '确认账单', exact: true }).click();
  await expectReviewRequired(page, '40.00');
  expect(await readTargetBill(bills)).toEqual({ status: 'DRAFT', total: '40.00', orders: 1, receipts: [] });
  await expectResponsive(page);
  await expectReviewRequired(page, '40.00');

  await page.getByRole('button', { name: '确认账单', exact: true }).click();
  await expect(page.getByRole('button', { name: '标记已收', exact: true })).toBeVisible();
  expect(await readTargetBill(bills)).toEqual({ status: 'CONFIRMED', total: '40.00', orders: 1, receipts: [] });
  expect(pageErrors).toEqual([]);
});

test('另一窗口录入抵扣使本期为零后，按旧金额确认不会自动结清', async ({ page, context }) => {
  test.setTimeout(150_000);
  const bills = await prepareBills(page);
  await page.goto(`/owner/agent-bills/${bills.targetBillId}`);
  await expect(billTotal(page)).toContainText('20.00');

  const other = await context.newPage();
  await other.goto(bills.entryPath);
  await amountInput(other, '抵扣').fill('20');
  await other.getByLabel('原因', { exact: true }).fill('质量调整');
  await other.getByRole('button', { name: '录入抵扣', exact: true }).click();
  await expect(other.getByRole('status')).toHaveText('抵扣已记录。草稿暂计 ¥ 20.00。');

  await page.getByRole('button', { name: '确认账单', exact: true }).click();
  await expectReviewRequired(page, '0.00');
  expect(await readTargetBill(bills)).toEqual({ status: 'DRAFT', total: '0.00', orders: 1, receipts: [] });

  await page.getByRole('button', { name: '确认账单', exact: true }).click();
  await expect(page.getByText('零元自动结清', { exact: true })).toBeVisible();
  expect(await readTargetBill(bills)).toEqual({ status: 'PAID', total: '0.00', orders: 1, receipts: ['0.00'] });
});

test('草稿生成后又有工单结算，脚本未就绪时确认也先补入新工单再要求核对', async ({ page }) => {
  test.setTimeout(150_000);
  const bills = await prepareBills(page);
  const late = await seedSettledExternalSalesOrder({ customerRef: `bill-late-${uniqueSuffix()}`, settledFee: '5.00', settledAt: bills.targetDate });
  await withDb(async (db) => {
    await db.query('UPDATE "Order" SET "submitterId"=$1, "createdById"=$1 WHERE id=$2', [bills.agentUserId, late.orderId]);
  });
  const scripts = await holdScripts(page);
  await page.goto(`/owner/agent-bills/${bills.targetBillId}`, { waitUntil: 'commit' });
  await expect(billTotal(page)).toContainText('20.00');
  await page.getByRole('button', { name: '确认账单', exact: true }).click({ noWaitAfter: true });
  await expectReviewRequired(page, '25.00');
  expect(scripts.count()).toBeGreaterThan(0);
  await expect(page.getByText('2 单', { exact: true })).toBeVisible();
  expect(await readTargetBill(bills)).toEqual({ status: 'DRAFT', total: '25.00', orders: 2, receipts: [] });

  await scripts.release();
  await page.getByRole('button', { name: '确认账单', exact: true }).click();
  await expect(page.getByRole('button', { name: '标记已收', exact: true })).toBeVisible();
  expect(await readTargetBill(bills)).toEqual({ status: 'CONFIRMED', total: '25.00', orders: 2, receipts: [] });
});

test('抵扣超过次月账单金额时，提示已计入的金额与剩余待计入的金额', async ({ page }) => {
  test.setTimeout(150_000);
  const bills = await prepareBills(page);
  await page.goto(bills.entryPath);
  await amountInput(page, '抵扣').fill('30');
  await page.getByLabel('原因', { exact: true }).fill('质量调整');
  await page.getByRole('button', { name: '录入抵扣', exact: true }).click();
  await expect(page.getByRole('status')).toHaveText('抵扣已记录。草稿暂计 ¥ 20.00，待抵扣 ¥ 10.00。余额将计入后续账单，无需再次录入。');
  expect(await readLedger(bills)).toEqual({ credits: ['-30.00'], allocations: ['-20.00'], targetTotal: '0.00' });
});

test('重新生成已确认账单所在月份，提示已确认账单未改动，不算作生成或更新', async ({ page }) => {
  test.setTimeout(150_000);
  const bills = await prepareBills(page);
  const readMonth = () => withDb(async (db) => {
    const source = await db.query<{ period: string; status: string; total: string; updatedAt: Date }>(
      'SELECT period, status::text AS status, "totalAmount"::text AS total, "updatedAt" FROM "AgentMonthlyBill" WHERE id=$1', [bills.sourceBillId]);
    const frozen = await db.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM "AgentMonthlyBill" WHERE period=$1 AND status<>'DRAFT'`, [source.rows[0]!.period]);
    return { source: source.rows[0]!, frozen: Number(frozen.rows[0]!.count) };
  });
  const before = await readMonth();
  expect(before.source.status).toBe('CONFIRMED');
  expect(before.frozen).toBeGreaterThan(0);
  const { period } = before.source;

  await page.goto(`/owner/agent-bills?period=${period}&agentUserId=${bills.agentUserId}`);
  await page.getByLabel('结算发生月', { exact: true }).fill(period);
  await page.getByRole('button', { name: '生成或更新草稿', exact: true }).click();
  await expect(page.getByText(new RegExp(`^${period} 账单：新建 \\d+ 张，更新草稿 \\d+ 张，已确认的 ${before.frozen} 张未改动(?:；.+)?$`))).toBeVisible();
  expect(await readMonth()).toEqual(before);
});

async function submitReceipt(page: Page, method: string, referenceNo: string) {
  await page.getByLabel('收款方式', { exact: true }).fill(method);
  await page.getByLabel('流水号', { exact: true }).fill(referenceNo);
  await page.getByRole('button', { name: '标记已收', exact: true }).click();
}

test('两个页面先后登记不同的收款资料，后提交的页面说明已登记的收款且本次资料未保存', async ({ page, context }) => {
  test.setTimeout(150_000);
  const bills = await prepareBills(page);
  const readReceipts = () => withDb(async (db) => (await db.query<{ status: string; amount: string; paymentMethod: string | null; referenceNo: string | null }>(
    `SELECT bill.status::text AS status, receipt.amount::text AS amount, receipt."paymentMethod", receipt."referenceNo"
       FROM "AgentMonthlyBillReceipt" receipt JOIN "AgentMonthlyBill" bill ON bill.id=receipt."billId"
      WHERE receipt."billId"=$1`, [bills.sourceBillId],
  )).rows);
  const billPath = `/owner/agent-bills/${bills.sourceBillId}`;
  const second = await context.newPage();
  const third = await context.newPage();
  for (const tab of [page, second, third]) {
    await tab.goto(billPath);
    await expect(tab.getByRole('button', { name: '标记已收', exact: true })).toBeVisible();
  }

  await submitReceipt(page, '银行转账', 'F232-BANK-001');
  await expect(page.getByRole('heading', { name: '收款记录', exact: true })).toBeVisible();
  expect(await readReceipts()).toEqual([{ status: 'PAID', amount: '100.00', paymentMethod: '银行转账', referenceNo: 'F232-BANK-001' }]);

  await submitReceipt(second, '微信', 'F232-WX-002');
  const conflict = second.getByRole('main').getByRole('alert');
  await expect(conflict).toContainText('该账单已登记收款 ¥ 100.00');
  await expect(conflict).toContainText('收款方式：银行转账');
  await expect(conflict).toContainText('流水号：F232-BANK-001');
  await expect(conflict).toContainText('本次填写的收款方式和流水号未保存');
  await expect(second.getByLabel('收款方式', { exact: true })).toHaveValue('微信');
  await expect(second.getByLabel('流水号', { exact: true })).toHaveValue('F232-WX-002');
  expect(await readReceipts()).toEqual([{ status: 'PAID', amount: '100.00', paymentMethod: '银行转账', referenceNo: 'F232-BANK-001' }]);

  // 另一页面填写的资料与已登记的一致，只是重复提交，照常显示已收款。
  await submitReceipt(third, '银行转账', 'F232-BANK-001');
  await expect(third.getByRole('heading', { name: '收款记录', exact: true })).toBeVisible();
  await expect(third.getByRole('main').getByRole('alert')).toHaveCount(0);
  expect(await readReceipts()).toEqual([{ status: 'PAID', amount: '100.00', paymentMethod: '银行转账', referenceNo: 'F232-BANK-001' }]);
});

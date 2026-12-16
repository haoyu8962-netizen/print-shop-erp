import { expect, test, type Page } from '@playwright/test';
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
  await expect(page.getByText(new RegExp(`^已生成或更新 \\d+ 张 ${period} 账单$`))).toBeVisible();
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
    agentUserId: source.agentUserId, targetPeriod: target.period,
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

/** 类型选项、按钮与金额标题必须表达同一个方向。 */
async function expectDirection(page: Page, kind: '抵扣' | '补收') {
  const other = kind === '抵扣' ? '补收' : '抵扣';
  await expect(page.getByRole('radio', { name: new RegExp(`^${kind}`) })).toBeChecked();
  await expect(page.getByRole('radio', { name: new RegExp(`^${other}`) })).not.toBeChecked();
  await expect(page.getByRole('button', { name: `录入${kind}`, exact: true })).toBeEnabled();
  await expect(page.getByLabel(new RegExp(`^${kind}金额`))).toBeVisible();
}

async function submitInvalidAmount(page: Page, kind: '抵扣' | '补收') {
  await page.getByLabel(new RegExp(`^${kind}金额`)).fill('10.001');
  await page.getByLabel('原因', { exact: true }).fill('核对后调整');
  await page.getByRole('button', { name: `录入${kind}`, exact: true }).click();
  await expect(page.getByText('金额无效，请填写最多两位小数的正数', { exact: true })).toBeVisible();
}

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
  await expect(page.getByLabel(/^补收金额/)).toHaveValue('10.001');
  await expect(page.getByLabel('原因', { exact: true })).toHaveValue('核对后调整');
  await page.getByLabel(/^补收金额/).fill('10');
  await page.getByRole('button', { name: '录入补收', exact: true }).click();
  await expect(page.getByRole('status')).toHaveText('补收已记录，已计入后续账单');
  expect(await readLedger(bills)).toEqual({ credits: ['10.00'], allocations: ['10.00'], targetTotal: '30.00' });

  // 登记成功后表单回到默认类型并清空，可继续录入下一笔。
  await expectDirection(page, '抵扣');
  await expect(page.getByLabel(/^抵扣金额/)).toHaveValue('');
  await expect(page.getByLabel('原因', { exact: true })).toHaveValue('');
  expect(pageErrors).toEqual([]);
});

test('抵扣金额校验失败后重填，按抵扣计入；抵扣用尽后默认改为补收', async ({ page }) => {
  test.setTimeout(120_000);
  const bills = await prepareBills(page);
  await page.goto(bills.entryPath);
  await submitInvalidAmount(page, '抵扣');
  await expectDirection(page, '抵扣');
  await page.getByLabel(/^抵扣金额/).fill('10');
  await page.getByRole('button', { name: '录入抵扣', exact: true }).click();
  await expect(page.getByRole('status')).toHaveText('抵扣已记录，已计入后续账单');
  expect(await readLedger(bills)).toEqual({ credits: ['-10.00'], allocations: ['-10.00'], targetTotal: '10.00' });

  // 剩余 90 元全部抵扣后只能补收，表单的默认类型随之改变。
  await expect(page.getByLabel(/^抵扣金额/)).toHaveAccessibleName(/90\.00/);
  await page.getByLabel(/^抵扣金额/).fill('90');
  await page.getByLabel('原因', { exact: true }).fill('整单退回');
  await page.getByRole('button', { name: '录入抵扣', exact: true }).click();
  await expect(page.getByText('该工单已无可抵扣金额，只能录补收。', { exact: true })).toBeVisible();
  await expectDirection(page, '补收');
  expect(await readLedger(bills)).toEqual({ credits: ['-10.00', '-90.00'], allocations: ['-10.00', '-10.00'], targetTotal: '0.00' });

  // 默认即为补收时，校验失败后重填同样保持补收。
  await page.reload();
  await submitInvalidAmount(page, '补收');
  await expectDirection(page, '补收');
  await page.getByLabel(/^补收金额/).fill('10');
  await page.getByRole('button', { name: '录入补收', exact: true }).click();
  await expect(page.getByRole('status')).toHaveText('补收已记录，已计入后续账单');
  const ledger = await readLedger(bills);
  expect(ledger.credits).toEqual(['-10.00', '-90.00', '10.00']);
});

import { expect, test, type Page } from '@playwright/test';
import {
  E2E_PASSWORD,
  E2E_USERS,
  login,
  midPreviousShanghaiMonth,
  seedSettledExternalSalesOrder,
  withDb,
} from './_helpers';

type CostRow = { category: string; description: string; amount: string; quantity: string | null; unit: string | null; unitPrice: string | null; remark: string | null };

const costRows = (orderId: string) => withDb(async (db) => (await db.query<CostRow>(
  `SELECT category::text, description, amount::text, quantity::text, unit, "unitPrice"::text, remark
     FROM "OrderCostEntry" WHERE "orderId" = $1 ORDER BY "createdAt", id`,
  [orderId],
)).rows);

function fields(page: Page) {
  const form = page.locator('form').filter({ has: page.getByRole('button', { name: /添加成本明细|正在保存/ }) });
  return {
    form,
    category: form.getByLabel('成本类型'),
    description: form.getByLabel('成本名称'),
    amount: form.getByLabel('金额（元）'),
    quantity: form.getByLabel('数量'),
    unit: form.getByLabel('单位'),
    unitPrice: form.getByLabel('单价'),
    remark: form.getByLabel('备注'),
    submit: form.getByRole('button', { name: '添加成本明细' }),
  };
}

test('补录成本的金额与数量乘单价不符时保留已填内容，改正后保存并清空', async ({ page }) => {
  // 工单详情页首次编译较慢，与其他详情页用例一致放宽整条用例的时限。
  test.setTimeout(120_000);
  const fixture = await seedSettledExternalSalesOrder({
    customerRef: `e2e-cost-entry-${Date.now()}`,
    settledFee: '100.00',
    settledAt: midPreviousShanghaiMonth(),
  });
  await login(page, { from: `/orders/${fixture.orderId}`, username: E2E_USERS.owner!.username, password: E2E_PASSWORD });
  await page.locator('#detail-costs > summary').click();
  await page.locator('#detail-costs summary').filter({ hasText: '添加成本明细' }).click();
  const cost = fields(page);
  await expect(cost.submit).toBeEnabled();

  await cost.category.selectOption({ label: '电费' });
  await cost.description.fill('补录车间电费');
  await cost.amount.fill('5');
  await cost.quantity.fill('2');
  await cost.unit.fill('度');
  await cost.unitPrice.fill('3');
  await cost.remark.fill('抄表核对');
  await cost.submit.click();

  await expect(cost.form.getByRole('alert')).toContainText('金额必须等于数量 × 单价');
  await expect(cost.category).toHaveValue('ELECTRICITY');
  await expect(cost.description).toHaveValue('补录车间电费');
  await expect(cost.amount).toHaveValue('5');
  await expect(cost.quantity).toHaveValue('2');
  await expect(cost.unit).toHaveValue('度');
  await expect(cost.unitPrice).toHaveValue('3');
  await expect(cost.remark).toHaveValue('抄表核对');
  expect(await costRows(fixture.orderId)).toEqual([]);

  // 只改金额即可保存。
  await cost.amount.fill('6');
  await cost.submit.click();
  await expect(cost.form.getByRole('status')).toHaveText('成本明细已记录。');
  await expect.poll(() => costRows(fixture.orderId)).toEqual([{
    category: 'ELECTRICITY', description: '补录车间电费', amount: '6.00',
    quantity: '2.000', unit: '度', unitPrice: '3.0000', remark: '抄表核对',
  }]);
  await expect(cost.category).toHaveValue('MATERIAL');
  for (const input of [cost.description, cost.amount, cost.quantity, cost.unit, cost.unitPrice, cost.remark]) {
    await expect(input).toHaveValue('');
  }

  // 保存后换了新的请求标识，下一笔同样内容另记一笔。
  await cost.description.fill('补录车间电费');
  await cost.amount.fill('6');
  await cost.submit.click();
  await expect.poll(async () => (await costRows(fixture.orderId)).length).toBe(2);
});

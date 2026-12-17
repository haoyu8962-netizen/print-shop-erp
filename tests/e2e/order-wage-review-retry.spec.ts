import { expect, test, type Locator, type Page } from '@playwright/test';
import { prepareScanProduction } from './_assigned-production';
import { login, withDb } from './_helpers';

test('同一份提成核定在另一个页面原样再提交时视为已保存，金额不同则提示刷新', async ({ page, context }) => {
  test.setTimeout(240_000);
  const errors: string[] = [];
  const row = prepareScanProduction<{ orderId: string; operationId: string }>(`
    const workers = [await facts.newWorker('核定师傅甲'), await facts.newWorker('核定师傅乙')];
    const order = await facts.releasedScanOrder([{ foilColors: ['亚金'], quantity: 2000, mode: 'SINGLE_STYLE', unitsPerPackage: 10 }]);
    for (const worker of workers) await facts.report(order.operations.foiling[0].id, worker, 1000, 1000);
    return { orderId: order.orderId, operationId: order.operations.foiling[0].id };`);
  const url = `/orders/${row.orderId}`;
  const saved = () => withDb(async (db) => (await db.query<{ adjustments: number; audits: number; amounts: string[] }>(`
    SELECT (SELECT count(*)::integer FROM "ProductionReport" WHERE "operationId" = $1 AND "entryType" = 'ADJUSTMENT') AS adjustments,
           (SELECT count(*)::integer FROM "BusinessAuditLog" WHERE "entityType" = 'ProductionWageReview' AND starts_with("entityId", $1)) AS audits,
           (SELECT array_agg(total ORDER BY total) FROM (SELECT sum(amount)::text AS total FROM "ProductionReport" WHERE "operationId" = $1 GROUP BY "reporterId") wages) AS amounts`, [row.operationId])).rows[0]);

  async function fillReview(target: Page, amount: string) {
    target.on('pageerror', (error) => errors.push(error.message));
    await target.goto(url);
    const form = target.getByRole('form', { name: '局部烫金提成核定' });
    const amounts = form.getByRole('textbox', { name: /核定提成/ });
    await expect(amounts).toHaveCount(2);
    await amounts.nth(0).fill(amount);
    await amounts.nth(1).fill(amount);
    await form.getByLabel('核定原因').fill('两位师傅平分提成');
    await form.getByRole('button', { name: '核对提成', exact: true }).click();
    await expect(form.getByText(new RegExp(`200\\.00 → .*${amount}\\.00`))).toHaveCount(2);
    return form;
  }
  const save = (form: Locator) => form.getByRole('button', { name: '保存核定', exact: true }).click();

  await login(page, { from: url });
  const [samePage, changedPage] = [await context.newPage(), await context.newPage()];
  const first = await fillReview(page, '190');
  const same = await fillReview(samePage, '190');
  const changed = await fillReview(changedPage, '185');

  await save(first);
  // 开发服务首次保存时要编译，后两次按常规时限等待。
  await expect(first.getByText(/当前提成 ¥\s*190\.00$/)).toHaveCount(2, { timeout: 30_000 });
  const result = { adjustments: 2, audits: 1, amounts: ['190.00', '190.00'] };
  expect(await saved()).toEqual(result);

  await save(same);
  await expect(same.getByText(/当前提成 ¥\s*190\.00$/).or(same.getByRole('alert'))).toHaveText([/190\.00$/, /190\.00$/], { timeout: 15_000 });
  expect(await saved()).toEqual(result);

  await save(changed);
  await expect(changed.getByRole('alert')).toContainText('这次核定已提交，请刷新后重新调整');
  expect(await saved()).toEqual(result);
  expect(errors).toEqual([]);
});

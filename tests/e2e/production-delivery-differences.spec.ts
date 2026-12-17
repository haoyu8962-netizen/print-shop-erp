import { expect, test } from '@playwright/test';
import { prepareAssignedProduction } from './_assigned-production';
import { login, withDb } from './_helpers';

test('发货前按工序和款式核对产量，改交期或多款相抵都不隐藏差异', async ({ page }) => {
  test.setTimeout(180_000);
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  const day = '2026-11-12';
  const orders = prepareAssignedProduction<{ carried: string; offset: string }>(`
    const day = '${day}';
    const [first, second] = [await facts.newWorker('沿用师傅'), await facts.newWorker('其他师傅')];
    const released = await facts.releasedOrder([first, second], day);
    await facts.register(released.jobs[0].id, 'BACKFILL', day, { quantity: '990', reason: '逐箱核实 990 个' });
    await facts.changePromisedDate(released.orderId, '2026-12-30');

    const both = await facts.newWorker('两款师傅');
    const styles = await facts.releasedStyles([{ worker: both, foilColors: ['亚金'] }, { worker: both, foilColors: ['红金'] }], day);
    await facts.register(styles.jobs[0].id, 'BACKFILL', day, { quantity: '2000', itemQuantities: { [styles.itemIds[0]]: '990', [styles.itemIds[1]]: '1010' } });
    return { carried: released.orderId, offset: styles.orderId };
  `);
  const ordered = () => withDb(async db => (await db.query<{ orderId: string; quantity: number }>(
    'SELECT "orderId", quantity FROM "OrderItem" WHERE "orderId" = ANY($1::text[]) ORDER BY "orderId", sequence', [[orders.carried, orders.offset]])).rows);
  const before = await ordered();

  await login(page, { from: `/orders/${orders.carried}#shipment-registration` });
  const differences = page.getByRole('complementary', { name: '生产数量差异' });
  await expect(differences).toContainText('局部烫金 · 验收款1 · 沿用师傅：订购 1000 个，实际完成 990 个（含改版前 990 个）');
  await expect(differences).not.toContainText('验收款2');

  await page.goto(`/orders/${orders.offset}#shipment-registration`);
  await expect(differences).toContainText('局部烫金 · 验收款1 · 两款师傅：订购 1000 个，实际完成 990 个。');
  await expect(differences).toContainText('局部烫金 · 验收款2 · 两款师傅：订购 1000 个，实际完成 1010 个。');

  await page.goto(`/orders/${orders.carried}#detail-production-records`);
  await expect(page.getByRole('region', { name: '生产安排与提成' })).toContainText('v2 · 局部烫金 · 沿用师傅 · 990 个 沿用已产数量');
  expect(await ordered()).toEqual(before);
  expect(errors).toEqual([]);
});

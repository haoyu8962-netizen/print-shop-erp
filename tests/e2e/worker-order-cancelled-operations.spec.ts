import { expect, test } from '@playwright/test';
import { prepareScanProduction } from './_assigned-production';
import { E2E_PASSWORD, login, withDb } from './_helpers';

test('师傅工单列表：工序全部取消的工单不再列出，仍有有效工序的工单能打开详情', async ({ browser }) => {
  test.setTimeout(180_000);
  const data = prepareScanProduction<{ machine: string; packer: string; cancelled: string; cancelledNo: string; partial: string; partialNo: string }>(`
    const machine = await facts.newWorker('取消验收烫金'); const packer = await facts.newPacker('取消验收打包');
    const style = [{ foilColors: ['亚金'], quantity: 1000, mode: 'SINGLE_STYLE', unitsPerPackage: 1 }];
    const cancelled = await facts.releasedScanOrder(style);
    const partial = await facts.releasedScanOrder(style);
    // 按未生产批准取消后，当前版本的工序保留为已取消。
    await db.productionOperation.updateMany({ where: { orderId: cancelled.orderId }, data: { status: 'CANCELLED' } });
    await db.productionProgressStep.updateMany({ where: { orderId: cancelled.orderId }, data: { status: 'CANCELLED' } });
    await db.productionOperation.updateMany({ where: { orderId: partial.orderId, operationType: 'PACKING' }, data: { status: 'CANCELLED' } });
    return { machine: machine.id, packer: packer.id, cancelled: cancelled.orderId, cancelledNo: cancelled.orderNo, partial: partial.orderId, partialNo: partial.orderNo };`);
  await withDb(db => db.query(`UPDATE "User" SET password = (SELECT password FROM "User" WHERE username = 'e2e-worker-hand') WHERE id = ANY($1)`, [[data.machine, data.packer]]));
  const counts = await withDb(db => db.query<{ status: string; n: number }>(`SELECT status::text, count(*)::int AS n FROM "ProductionOperation" WHERE "orderId" = $1 GROUP BY status`, [data.cancelled]));
  expect(counts.rows).toEqual([{ status: 'CANCELLED', n: 2 }]);

  for (const workerId of [data.machine, data.packer]) {
    const context = await browser.newContext();
    const page = await context.newPage();
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    await login(page, { username: workerId, password: E2E_PASSWORD, from: '/worker/orders' });
    await page.goto(`/worker/orders?q=${encodeURIComponent(data.cancelledNo)}`);
    await expect(page.getByText('没有匹配的工单')).toBeVisible();
    await expect(page.locator(`a[href="/worker/orders/${data.cancelled}"]`)).toHaveCount(0);

    await page.goto(`/worker/orders?q=${encodeURIComponent(data.partialNo)}`);
    const card = page.locator(`a[href="/worker/orders/${data.partial}"]`);
    if (workerId === data.machine) {
      await expect(card).toContainText('0/1 已完成');
      await card.click();
      await expect(page).toHaveURL(new RegExp(`/worker/orders/${data.partial}$`));
      await expect(page.getByRole('heading', { level: 1, name: '工序工单' })).toBeVisible();
      await expect(page.getByText(`${data.partialNo} · 第 1 版`)).toBeVisible();
    } else {
      await expect(page.getByText('没有匹配的工单')).toBeVisible();
      await expect(card).toHaveCount(0);
    }
    expect(errors).toEqual([]);
    await context.close();
  }
});

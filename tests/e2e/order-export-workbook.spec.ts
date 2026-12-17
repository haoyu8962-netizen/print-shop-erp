import { readFile } from 'node:fs/promises';
import { expect, test, type Page } from '@playwright/test';
import { readWorkbookSheets } from '../durable/_xlsx';
import { prepareAssignedProduction } from './_assigned-production';
import { E2E_PASSWORD, E2E_USERS, login, withDb } from './_helpers';

/** 其他套件不使用的日期。 */
const WORK_DAY = '2026-12-04';

/** 在工单列表按当前筛选导出，下载后读出各工作表。 */
async function exportFiltered(page: Page, count: number) {
  await page.getByRole('button', { name: '导出工单', exact: true }).click();
  const panel = page.getByRole('dialog', { name: '导出工单', exact: true });
  await panel.getByRole('button', { name: `导出筛选结果（${count} 条）`, exact: true }).click();
  await expect(panel.getByText('导出已生成。', { exact: true })).toBeVisible({ timeout: 30_000 });
  const newest = panel.getByRole('list', { name: '最近导出记录' }).getByRole('listitem').first();
  await expect(newest).toContainText(`${count} 张工单`);
  const downloaded = page.waitForEvent('download');
  await newest.getByRole('button', { name: '下载', exact: true }).click();
  const download = await downloaded;
  expect(await download.failure()).toBeNull();
  return readWorkbookSheets(await readFile(await download.path()));
}

test('待补录提成的筛选结果可以导出，文件内工单与列表一致', async ({ page }) => {
  test.setTimeout(150_000);
  const orders = prepareAssignedProduction<{ salesId: string; pendingId: string; pendingOrderNo: string }>(`
    const [pending, paid] = [await facts.releasedOrder([await facts.newWorker()], '${WORK_DAY}'), await facts.releasedOrder([await facts.newWorker()], '${WORK_DAY}')];
    await db.productionJob.update({ where: { id: pending.jobs[0].id }, data: { manualPricing: true } });
    for (const order of [pending, paid]) await facts.register(order.jobs[0].id, 'BACKFILL', '${WORK_DAY}');
    return { salesId: facts.sales.id, pendingId: pending.orderId, pendingOrderNo: (await db.order.findUniqueOrThrow({ where: { id: pending.orderId } })).orderNo };
  `);
  await login(page, { from: `/orders?queue=all&submitterId=${orders.salesId}`, username: E2E_USERS.owner!.username, password: E2E_PASSWORD });
  const list = page.getByRole('list', { name: '管理端工单列表', exact: true }).locator(':scope > li');
  await expect(list).toHaveCount(2);
  await page.getByRole('link', { name: '待补录提成', exact: true }).first().click();
  await expect(page).toHaveURL(/pendingWages=yes/);
  await expect(list).toHaveCount(1);
  await expect(list).toHaveAttribute('data-order-id', orders.pendingId);

  const sheets = await exportFiltered(page, 1);
  expect(sheets['工单']!.map((row) => row['工单号'])).toEqual([orders.pendingOrderNo]);
  const saved = await withDb((db) => db.query<{ status: string; matchedOrderCount: number; filters: unknown }>(
    'SELECT status::text, "matchedOrderCount", filters FROM "OrderExport" ORDER BY "createdAt" DESC LIMIT 1'));
  expect(saved.rows[0]).toMatchObject({ status: 'READY', matchedOrderCount: 1, filters: { scope: 'filtered' } });
});

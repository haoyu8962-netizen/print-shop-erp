import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { todayShanghai } from '../../lib/dashboard/shanghai-clock';
import { formatYmd } from '../../lib/format/dates';
import { seedProductionDispatchFixture } from '../visual/production-dispatch-fixture';
import { E2E_PASSWORD, login, withDb } from './_helpers';

const yesterday = () => todayShanghai(new Date(Date.now() - 86_400_000));

test('只完成浮雕的师傅经登记、预览和锁定得到 100 元日薪，没有提成行', async ({ page }) => {
  test.setTimeout(120_000);
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  const date = yesterday();
  const fixture = await seedProductionDispatchFixture();
  const workerId = `emboss-${randomUUID()}`;
  await withDb(async db => {
    await db.query(`INSERT INTO "User" (id, username, password, "displayName", role, "workerType", "machineType", "employmentType", "updatedAt") SELECT $1::text, $1::text::citext, password, '浮雕师傅', 'WORKER', 'MACHINE', 'WINDMILL', 'FULL_TIME', now() FROM "User" WHERE username='e2e-worker-hand'`, [workerId]);
    await db.query(`UPDATE "OrderItem" SET crafts = crafts || ARRAY[(SELECT id FROM "Craft" WHERE code='EMBOSS')] WHERE "orderId"=$1`, [fixture.id]);
  });

  await login(page, { username: 'e2e-owner', password: E2E_PASSWORD, from: `/orders/production?ids=${fixture.id}` });
  await page.getByRole('combobox', { name: '局部烫金 · 1000 个' }).selectOption(fixture.workerId);
  await page.getByRole('combobox', { name: /浮雕/ }).selectOption(workerId);
  await page.getByRole('button', { name: '核对排单' }).click();
  await page.getByRole('button', { name: '发布排单', exact: true }).click();
  await expect(page.getByRole('status')).toContainText('已安排 1 张工单');

  // 当日工资不能锁定，这里把下发时间前移一天，再由页面补登记昨天的实际生产。
  const jobId = await withDb(async db => {
    await db.query(`UPDATE "ProductionProgressStep" SET "createdAt" = "createdAt" - interval '1 day' WHERE "orderId"=$1`, [fixture.id]);
    return (await db.query<{ id: string }>('SELECT id FROM "ProductionJob" WHERE "orderId"=$1 AND "workerId"=$2', [fixture.id, workerId])).rows[0]!.id;
  });
  await page.goto(`/orders/${fixture.id}#production-job-${jobId}`);
  const job = page.locator(`[id="production-job-${jobId}"]`);
  await job.getByLabel('实际生产日期').fill(date);
  await job.getByLabel('核定或补登记说明').fill('核对昨日浮雕产量');
  await job.getByRole('button', { name: '补登记完成', exact: true }).click();
  await expect(job).toContainText(`实际生产日期：${formatYmd(date)}`);

  await page.goto(`/owner/salary/piecework?date=${date}`);
  const candidate = page.locator('tr').filter({ hasText: workerId });
  await expect(candidate).toContainText('100.00');
  await expect(candidate).toContainText('日薪补足');
  await candidate.getByRole('button', { name: '锁定结算', exact: true }).click();
  await page.getByRole('alertdialog').getByRole('button', { name: '锁定结算', exact: true }).click();
  await expect(page.getByText('计件结算已锁定', { exact: true })).toBeVisible();

  const facts = await withDb(async db => ({
    settlements: (await db.query(`SELECT "reportAmount"::text AS report, "adjustmentAmount"::text AS adjustment, "payableAmount"::text AS payable, snapshot->'dailyMinimum'->'production' AS production
      FROM "PieceworkSettlement" WHERE "reporterId"=$1 AND "workDate"=$2::date`, [workerId, date])).rows,
    wages: (await db.query('SELECT id FROM "ProductionWage" WHERE "workerId"=$1', [workerId])).rowCount,
  }));
  expect(facts.settlements).toEqual([{ report: '0.00', adjustment: '100.00', payable: '100.00',
    production: [{ jobId, orderId: fixture.id, label: expect.stringContaining('浮雕'), completedQty: '1000', recordSource: 'ADMIN_BACKFILL' }] }]);
  expect(facts.wages).toBe(0);
  expect(errors).toEqual([]);
});

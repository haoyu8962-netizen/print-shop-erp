import { randomUUID } from 'node:crypto';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { todayShanghai } from '../../lib/dashboard/shanghai-clock';
import { seedProductionDispatchFixture } from '../visual/production-dispatch-fixture';
import { prepareAssignedProduction } from './_assigned-production';
import { E2E_PASSWORD, login, withDb } from './_helpers';

/** wages 是每笔提成的计薪数量；同库其他用例会发布新工价，金额由 PostgreSQL 套件按固定工价核对。 */
type Job = { id: string; version: number; status: string; planned: number; completed: number | null; review: string | null; wages: string[] };

async function jobs(orderId: string): Promise<Job[]> {
  return withDb(async db => (await db.query<Job>(
    `SELECT job.id, job."workOrderVersion" AS version, job.status, job."plannedQty"::integer AS planned, job."completedQty"::integer AS completed, review.status AS review,
        ARRAY(SELECT snapshot->>'completedQty' FROM "ProductionWage" WHERE "jobId" = job.id AND amount > 0 ORDER BY id) AS wages
       FROM "ProductionJob" job LEFT JOIN "ProductionFactReview" review ON review."jobId" = job.id WHERE job."orderId" = $1 ORDER BY job."workOrderVersion"`, [orderId])).rows);
}
const jobAt = async (orderId: string, version: number) => (await jobs(orderId)).find(job => job.version === version)!;
const panel = (page: Page, id: string): Locator => page.locator(`[id="production-job-${id}"]`);

async function publish(page: Page, orderId: string, quantity: number, workerId: string) {
  await page.goto(`/orders/production?ids=${orderId}`);
  await page.getByRole('combobox', { name: `局部烫金 · ${quantity} 个` }).selectOption(workerId);
  await page.getByRole('button', { name: '核对排单' }).click();
  await page.getByRole('button', { name: '发布排单', exact: true }).click();
  await expect(page.getByRole('status')).toContainText('已安排 1 张工单');
}

async function verifyUnproduced(page: Page, jobId: string) {
  const job = panel(page, jobId);
  const form = job.locator('form').filter({ has: page.getByRole('button', { name: '记录未生产依据' }) });
  await form.getByLabel('核对依据').fill('现场核实尚未生产');
  await form.getByRole('checkbox', { name: '已核实该次任务没有实际生产' }).click();
  await form.getByRole('button', { name: '记录未生产依据' }).click();
  await expect(job).toContainText('已核实未生产：现场核实尚未生产');
}

/** 独立师傅承接 v1 的 1,000 个并核实未生产，再改版为 v2 的 1,300 个；可在旧版另加一项由同一师傅承接的起凸任务。 */
async function revisedOrder(page: Page, siblingId?: string) {
  const fixture = await seedProductionDispatchFixture();
  const workerId = `history-${randomUUID()}`;
  await withDb(db => db.query(`INSERT INTO "User" (id, username, password, "displayName", role, "workerType", "machineType", "employmentType", "updatedAt") SELECT $1::text, $1::text::citext, password, '核对师傅', 'WORKER', 'MACHINE', 'HAND_PRESS', 'FULL_TIME', now() FROM "User" WHERE username='e2e-worker-hand'`, [workerId]));
  await publish(page, fixture.id, 1000, workerId);
  const old = await jobAt(fixture.id, 1);
  await page.goto(`/orders/${fixture.id}#production-job-${old.id}`);
  await verifyUnproduced(page, old.id);
  // 改单审批流程由其他用例覆盖；这里直接准备改版后的明细，再从页面安排新版生产。
  await withDb(async db => {
    await db.query('BEGIN');
    if (siblingId) {
      await db.query(`INSERT INTO "ProductionProgressStep" (id, "orderId", "orderItemId", "craftId", "craftCode", "craftName", "plannedQty", "workOrderVersion", "updatedAt")
        SELECT $1, $2, $3, id, code, name, 1000, 1, now() FROM "Craft" WHERE code = 'EMBOSS'`, [`${siblingId}-step`, fixture.id, `${fixture.id}-item`]);
      await db.query(`INSERT INTO "ProductionJob" (id, "orderId", "workOrderVersion", "progressStepId", "workerId", "workerName", label, "sourceKey", "plannedQty", status, snapshot, "updatedAt")
        SELECT $1, "orderId", 1, $2, "workerId", "workerName", '起凸', 'EMBOSS:' || "orderId", 1000, 'CANCELLED', jsonb_set(snapshot, '{lane}', '"EMBOSS"'), now() FROM "ProductionJob" WHERE id = $3`, [siblingId, `${siblingId}-step`, old.id]);
    }
    await db.query(`UPDATE "ProductionJob" SET status = 'CANCELLED', revision = revision + 1 WHERE id = $1`, [old.id]);
    await db.query(`UPDATE "ProductionOperation" SET status = 'CANCELLED' WHERE "orderId" = $1`, [fixture.id]);
    await db.query(`UPDATE "ProductionProgressStep" SET status = 'CANCELLED' WHERE "orderId" = $1`, [fixture.id]);
    await db.query(`UPDATE "OrderItem" SET quantity = 1300 WHERE "orderId" = $1`, [fixture.id]);
    await db.query(`UPDATE "OrderPackagingGroup" SET "actualBagCount" = 1300 WHERE "orderId" = $1`, [fixture.id]);
    await db.query(`UPDATE "Order" SET "workOrderVersion" = 2, status = 'CONFIRMED' WHERE id = $1`, [fixture.id]);
    await db.query('COMMIT');
  });
  await publish(page, fixture.id, 1300, workerId);
  return { orderId: fixture.id, workerId, oldId: old.id, nextId: (await jobAt(fixture.id, 2)).id };
}

test.beforeEach(async ({ page }) => {
  test.setTimeout(240_000);
  await login(page, { username: 'e2e-owner', password: E2E_PASSWORD, from: '/orders' });
});

/** 在旧版记录中确认 990 个已包含在指定的后续登记内。 */
async function includeInLater(page: Page, oldId: string, nextId: string) {
  const form = panel(page, oldId).locator('form').filter({ has: page.getByRole('button', { name: '确认已计入后续登记' }) });
  await form.getByRole('combobox', { name: '关联后续生产登记' }).selectOption(nextId);
  await form.getByLabel('全部已包含的实际数量').fill('990');
  await form.getByLabel('原实际生产日期').fill(todayShanghai());
  await form.getByRole('checkbox', { name: /已核实旧产量与原师傅原日工资义务/ }).click();
  await form.getByLabel('核对依据').fill('原始记录显示旧产量已计入新版登记');
  await form.getByRole('button', { name: '确认已计入后续登记' }).click();
}

async function openHistoryReview(page: Page, orderId: string, oldId: string) {
  await page.goto(`/orders/${orderId}#production-job-${oldId}`);
  const old = panel(page, oldId);
  await expect(old).toHaveAttribute('open');
  await old.locator('form').filter({ has: page.getByRole('button', { name: '建立历史核对记录' }) }).getByLabel('核对依据').fill('核对旧版实际产量');
  await old.getByRole('button', { name: '建立历史核对记录' }).click();
  await expect(old).toContainText('历史生产待核对：核对旧版实际产量');
}

async function backfill(page: Page, orderId: string, jobId: string, settledDay = false) {
  await page.goto(`/orders/${orderId}#production-job-${jobId}`);
  const job = panel(page, jobId);
  await job.getByLabel('核定或补登记说明').fill('逐箱核实 1300 个');
  if (settledDay) await job.getByRole('checkbox', { name: /原日工资已结算，仅登记实际生产及待补工资/ }).click();
  await job.getByRole('button', { name: '补登记完成', exact: true }).click();
  await expect(job).toContainText('已登记完成');
}

/** 当天工资不能从页面锁定，这里直接准备当天已结算的零金额结算单。 */
async function settleToday(workerId: string) {
  await withDb(db => db.query(`INSERT INTO "PieceworkSettlement" (id, "reporterId", "workDate", status, "reportAmount", "payableAmount", snapshot, "lockedAt", "updatedAt")
    VALUES ($1, $2, $3::date, 'LOCKED', 0, 0, '{}'::jsonb, now(), now())`,[`settlement-${randomUUID()}`, workerId, todayShanghai()]));
}

test('先关闭恢复产量的待补工资，再核对其他旧任务后，新版仍只剩未做数量', async ({ page }) => {
  const siblingId = `sibling-${randomUUID()}`;
  const { orderId, workerId, oldId, nextId } = await revisedOrder(page, siblingId);
  await page.goto(`/orders/${orderId}#production-job-${nextId}`);
  await verifyUnproduced(page, nextId);
  await settleToday(workerId);
  await openHistoryReview(page, orderId, siblingId);
  await openHistoryReview(page, orderId, oldId);
  const old = panel(page, oldId);
  await old.getByLabel('完成数量', { exact: true }).fill('990');
  await old.getByLabel('核定或补登记说明').fill('原始记录显示实际完成 990 个');
  await old.getByRole('checkbox', { name: /原日工资已结算，仅登记实际生产及待补工资/ }).click();
  await old.getByRole('button', { name: '核定历史生产' }).click();
  await expect(old).toContainText('本次工资待补发');
  await expect(old).not.toHaveAttribute('open');
  await old.locator('summary').first().click();
  await old.locator('form').filter({ has: page.getByRole('button', { name: '据证关闭待补工资' }) }).getByLabel('核对依据').fill('工资已在原结算外付清');
  await old.getByRole('button', { name: '据证关闭待补工资' }).click();
  await expect(old).not.toContainText('本次工资待补发');
  await page.goto(`/orders/${orderId}#production-job-${siblingId}`);
  await page.reload();
  await expect(panel(page, siblingId)).toHaveAttribute('open');
  await verifyUnproduced(page, siblingId);
  await page.goto(`/orders/${orderId}`);
  await expect(panel(page, nextId)).toContainText('v2 · 局部烫金 · 核对师傅 · 310 个');
  const rows = await jobs(orderId);
  expect(rows.find(job => job.id === oldId)).toEqual({ id: oldId, version: 1, status: 'COMPLETED', planned: 1000, completed: 990, review: 'DISMISSED', wages: [] });
  expect(rows.find(job => job.id === nextId)).toEqual({ id: nextId, version: 2, status: 'PENDING', planned: 310, completed: null, review: 'UNPRODUCED', wages: [] });
  expect(await withDb(async db => (await db.query(`SELECT "manualPricing" FROM "ProductionJob" WHERE id = $1`, [nextId])).rows)).toEqual([{ manualPricing: true }]);
});

test('后续登记只有待补工资时可以确认旧产量已包含', async ({ page }) => {
  const { orderId, workerId, oldId, nextId } = await revisedOrder(page);
  await settleToday(workerId);
  await backfill(page, orderId, nextId, true);
  await expect(panel(page, nextId)).toContainText('本次工资待补发');
  await openHistoryReview(page, orderId, oldId);
  await includeInLater(page, oldId, nextId);
  await expect(panel(page, oldId)).toContainText('已核实计入后续登记，未新增产量或工资');
  expect(await jobs(orderId)).toEqual([
    { id: oldId, version: 1, status: 'CANCELLED', planned: 1000, completed: null, review: 'RESOLVED', wages: [] },
    { id: nextId, version: 2, status: 'COMPLETED', planned: 1300, completed: 1300, review: 'WAGES_DUE', wages: [] },
  ]);
});

test('已包含旧产量的登记不能更正为没有实际生产', async ({ page }) => {
  const { orderId, oldId, nextId } = await revisedOrder(page);
  await backfill(page, orderId, nextId);
  await openHistoryReview(page, orderId, oldId);
  const next = panel(page, nextId);
  // 另一页面在建立包含关系前已打开更正确认，提交时仍须拒绝。
  await page.goto(`/orders/${orderId}#production-job-${nextId}`);
  await next.getByRole('button', { name: '更正误登记', exact: true }).click();
  const dialog = page.getByRole('alertdialog');
  await dialog.getByLabel('误登记原因').fill('误登记，未实际生产');
  const other = await page.context().newPage();
  await other.goto(`/orders/${orderId}#production-job-${oldId}`);
  await includeInLater(other, oldId, nextId);
  await expect(panel(other, oldId)).toContainText('已核实计入后续登记，未新增产量或工资');
  await dialog.getByRole('button', { name: '更正误登记', exact: true }).click();
  await expect(next).toContainText('本次登记已包含工单 v1 核实的旧产量 990 个，不能按没有实际生产更正');
  await page.reload();
  await expect(next).toContainText('本次登记已包含工单 v1 核实的旧产量 990 个，不能更正为没有实际生产');
  await expect(next.getByRole('button', { name: '更正误登记' })).toHaveCount(0);
  expect(await jobs(orderId)).toEqual([
    { id: oldId, version: 1, status: 'CANCELLED', planned: 1000, completed: null, review: 'RESOLVED', wages: [] },
    { id: nextId, version: 2, status: 'COMPLETED', planned: 1300, completed: 1300, review: null, wages: ['1300'] },
  ]);
});

test('只改交期后，按原下发日补登记的待补工资可以关闭', async ({ page }) => {
  const day = '2026-11-10';
  const { orderId, jobId } = prepareAssignedProduction<{ orderId: string; jobId: string }>(`
    const worker = await facts.newWorker('核对师傅');
    const { orderId } = await facts.releasedOrder([worker], '${day}');
    const [job] = await facts.changePromisedDate(orderId, '2026-12-28');
    await facts.attendance(worker.id, '${day}');
    await lockDay(worker.id, '${day}');
    return { orderId, jobId: job.id };`);
  await page.goto(`/orders/${orderId}#production-job-${jobId}`);
  const job = panel(page, jobId);
  await job.getByLabel('实际生产日期').fill(day);
  await job.getByLabel('核定或补登记说明').fill('原始记录显示当天已完成');
  await job.getByRole('checkbox', { name: /原日工资已结算，仅登记实际生产及待补工资/ }).click();
  await job.getByRole('button', { name: '补登记完成', exact: true }).click();
  await expect(job).toContainText('本次工资待补发');
  await job.locator('form').filter({ has: page.getByRole('button', { name: '据证关闭待补工资' }) }).getByLabel('核对依据').fill('已凭签收单线下付清');
  await job.getByRole('button', { name: '据证关闭待补工资' }).click();
  await expect(job).not.toContainText('本次工资待补发');
  expect(await withDb(async db => (await db.query(`SELECT status, "periodStart"::date::text AS start, "periodEnd"::date::text AS end FROM "ProductionFactReview" WHERE "jobId" = $1`, [jobId])).rows))
    .toEqual([{ status: 'DISMISSED', start: day, end: day }]);
});

test('脚本就绪前填写的生产日期已结算时，仍提示只登记待补工资', async ({ page }) => {
  const day = '2026-11-12';
  const { orderId, jobId } = prepareAssignedProduction<{ orderId: string; jobId: string }>(`
    const worker = await facts.newWorker('核对师傅');
    const { orderId } = await facts.releasedOrder([worker], '${day}');
    const [job] = await facts.changePromisedDate(orderId, '2026-12-28');
    await facts.attendance(worker.id, '${day}');
    await lockDay(worker.id, '${day}');
    return { orderId, jobId: job.id };`);
  let release = () => {};
  const released = new Promise<void>((resolve) => { release = resolve; });
  await page.route('**/_next/static/**/*.js*', async (route) => { await released; await route.continue(); });
  await page.goto(`/orders/${orderId}#production-job-${jobId}`, { waitUntil: 'commit' });
  const job = panel(page, jobId);
  const date = job.getByLabel('实际生产日期');
  await expect(date).toBeAttached();
  // 面板在脚本就绪前可能仍收起，直接按浏览器原生方式填写。
  await date.evaluate((input: HTMLInputElement, value) => {
    input.value = value;
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
  }, day);
  release();
  await expect(job).toHaveAttribute('open');
  await expect(job.getByRole('checkbox', { name: /原日工资已结算，仅登记实际生产及待补工资/ })).toBeVisible();
  await expect(date).toHaveValue(day);
});

test('新版有待审数量申请时先核定申请，再核对旧产量', async ({ page, browser }) => {
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  const { orderId, workerId, oldId, nextId } = await revisedOrder(page);
  const context = await browser.newContext({ baseURL: test.info().project.use.baseURL });
  try {
    const worker = await context.newPage();
    await login(worker, { from: `/worker/tasks/${nextId}`, username: workerId, password: E2E_PASSWORD });
    await worker.getByText('实际数量与计划不一致？上报数量').click();
    await worker.getByLabel('实际完成数量').fill('1270');
    await worker.getByLabel('数量修改原因').fill('实际完成 1270 个');
    await worker.getByRole('button', { name: '提交数量审批', exact: true }).click();
    await expect(worker.getByRole('status')).toContainText('数量待审批');
  } finally {
    await context.close();
  }

  await page.goto(`/orders/${orderId}#production-job-${oldId}`);
  const old = panel(page, oldId); const next = panel(page, nextId);
  await expect(old).toHaveAttribute('open');
  await expect(old.getByRole('link', { name: '先核定工单 v2 的申请' })).toBeVisible();
  await expect(old.getByRole('button', { name: '建立历史核对记录' })).toHaveCount(0);

  // 两项已同时未决的存量工单：恢复旧产量会提示先处理新版，新版申请仍可驳回。
  await withDb(db => db.query(`UPDATE "ProductionFactReview" SET status = 'OPEN', "resolvedAt" = NULL, "resolvedById" = NULL, revision = revision + 1 WHERE "jobId" = $1`, [oldId]));
  await page.reload();
  await old.getByLabel('完成数量').fill('990');
  await old.getByLabel('核定或补登记说明').fill('原始记录显示完成 990 个');
  await old.getByRole('button', { name: '核定历史生产' }).click();
  await expect(old).toContainText('请先处理后续任务，不能重复计产');
  await next.getByRole('checkbox', { name: /驳回前已核实没有实际生产/ }).click();
  await next.getByLabel('核定或补登记说明').fill('申请误报，新版尚未生产');
  await next.getByRole('button', { name: '驳回数量申请' }).click();
  await expect.poll(async () => (await jobAt(orderId, 2)).status).toBe('PENDING');
  await expect(next).toContainText('已核实未生产：申请误报，新版尚未生产');

  // 处理完新版后不用重填，旧产量按第一次填写的内容核定。
  await expect(old.getByLabel('完成数量')).toHaveValue('990');
  await expect(old.getByLabel('核定或补登记说明')).toHaveValue('原始记录显示完成 990 个');
  await old.getByRole('button', { name: '核定历史生产' }).click();
  await expect.poll(async () => (await jobAt(orderId, 1)).status).toBe('COMPLETED');
  expect(await jobs(orderId)).toEqual([
    { id: oldId, version: 1, status: 'COMPLETED', planned: 1000, completed: 990, review: 'RESOLVED', wages: ['990'] },
    { id: nextId, version: 2, status: 'PENDING', planned: 310, completed: null, review: 'UNPRODUCED', wages: [] },
  ]);
  expect(errors).toEqual([]);
});

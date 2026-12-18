import { expect, test } from '@playwright/test';
import { prepareAssignedProduction } from './_assigned-production';
import { E2E_PASSWORD, E2E_USERS, login, withDb } from './_helpers';

test('逐款数量与合计不一致时保留管理员填写的全部内容，改正后一次登记成功', async ({ page }) => {
  test.setTimeout(120_000);
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  const { orderId, jobId } = prepareAssignedProduction<{ orderId: string; jobId: string }>(`
    const worker = await facts.newWorker('两款补登记师傅');
    const released = await facts.releasedStyles([{ worker, foilColors: ['亚金'] }, { worker, foilColors: ['红金'] }], '2026-11-12');
    return { orderId: released.orderId, jobId: released.jobs[0].id };
  `);
  const facts = () => withDb(async db => (await db.query<{ status: string; total: string | null; items: Record<string, string> | null; day: string | null }>(
    `SELECT status::text, "completedQty"::int::text AS total, snapshot->'actualItemQuantities' AS items, "workDate"::text AS day FROM "ProductionJob" WHERE id=$1`, [jobId])).rows[0]);

  await login(page, { from: `/orders/${orderId}#detail-production-records` });
  const job = page.locator(`[id="production-job-${jobId}"]`);
  await job.getByLabel('完成数量', { exact: true }).fill('1990');
  await job.getByLabel('实际生产日期').fill('2026-11-12');
  await job.getByLabel('验收款1', { exact: true }).fill('980');
  await job.getByLabel('验收款2', { exact: true }).fill('1000');
  await job.getByLabel('核定或补登记说明').fill('按车间原始数据补登记');
  await job.getByRole('button', { name: '补登记完成' }).click();
  await expect(job.getByRole('status')).toContainText('合计');
  await expect(job.getByRole('button', { name: '补登记完成' })).toBeEnabled();
  await expect(job.getByLabel('完成数量', { exact: true })).toHaveValue('1990');
  await expect(job.getByLabel('验收款1', { exact: true })).toHaveValue('980');
  await expect(job.getByLabel('验收款2', { exact: true })).toHaveValue('1000');
  await expect(job.getByLabel('实际生产日期')).toHaveValue('2026-11-12');
  await expect(job.getByLabel('核定或补登记说明')).toHaveValue('按车间原始数据补登记');
  expect(await facts()).toMatchObject({ status: 'PENDING', total: null });

  await job.getByLabel('验收款1', { exact: true }).fill('990');
  await job.getByRole('button', { name: '补登记完成' }).click();
  await expect(job.getByText('已登记完成', { exact: true })).toBeVisible();
  const saved = await facts();
  expect(saved).toMatchObject({ status: 'COMPLETED', total: '1990', day: '2026-11-12' });
  expect(Object.values(saved.items!).map(Number).sort()).toEqual([1000, 990].sort());
  expect(errors).toEqual([]);
});

test('核定历史生产因后续版本已有生产被拒绝时，同一任务各表单的填写都保留，勾选额外生产后按原填写登记', async ({ page }) => {
  test.setTimeout(150_000);
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  // 旧版两款各 1,000 个，先核实未生产；改版为每款 1,300 个并登记完成后，再建立旧版的历史核对记录。
  const { orderId, oldId, nextId } = prepareAssignedProduction<{ orderId: string; oldId: string; nextId: string }>(`
    const { reviewProductionFact } = require('./lib/production/fact-review.ts');
    const { activateProductionOperationsInTx } = require('./lib/production/operation-materialization-service.ts');
    const worker = await facts.newWorker('历史核定师傅');
    const { orderId, jobs: [old] } = await facts.releasedStyles([{ worker, foilColors: ['亚金'] }, { worker, foilColors: ['红金'] }], '2026-11-12');
    const review = { jobId: old.id, jobRevision: old.revision, reason: '核对原始生产记录' };
    await reviewProductionFact({ ...review, reviewRevision: -1, mode: 'UNPRODUCED', notActuallyProduced: true }, facts.admin);
    await db.$transaction(async tx => {
      await tx.orderItem.updateMany({ where: { orderId }, data: { quantity: 1300 } });
      await tx.orderPackagingGroup.updateMany({ where: { orderId }, data: { actualBagCount: 1300 } });
      await tx.order.update({ where: { id: orderId }, data: { workOrderVersion: 2 } });
      await activateProductionOperationsInTx(tx, orderId, facts.admin, undefined, { targetStatus: 'RELEASED', allowVersionRematerialization: true });
    });
    await db.productionOperation.updateMany({ where: { orderId, workOrderVersion: 2 }, data: { createdAt: new Date('2026-11-14T09:00:00+08:00') } });
    const next = await db.productionJob.findFirstOrThrow({ where: { orderId, workOrderVersion: 2 } });
    await facts.register(next.id, 'BACKFILL', '2026-11-14', { quantity: '2600' });
    await reviewProductionFact({ ...review, jobRevision: (await facts.jobOf(old.id)).revision, reviewRevision: 0, mode: 'OPEN' }, facts.admin);
    return { orderId, oldId: old.id, nextId: next.id };
  `);
  const facts = (id: string) => withDb(async db => (await db.query<{ status: string; total: string | null; items: Record<string, string> | null; day: string | null; review: string | null; wages: number }>(
    `SELECT job.status::text, job."completedQty"::int::text AS total, job.snapshot->'actualItemQuantities' AS items, job."workDate"::text AS day, review.status::text AS review,
        (SELECT count(*)::int FROM "ProductionWage" WHERE "jobId" = job.id) AS wages
       FROM "ProductionJob" job LEFT JOIN "ProductionFactReview" review ON review."jobId" = job.id WHERE job.id = $1`, [id])).rows[0]);
  const next = await facts(nextId);
  expect(next).toMatchObject({ status: 'COMPLETED', total: '2600', day: '2026-11-14', wages: 1 });

  await login(page, { from: `/orders/${orderId}#production-job-${oldId}` });
  const job = page.locator(`[id="production-job-${oldId}"]`);
  const formOf = (button: string) => job.locator('form').filter({ has: page.getByRole('button', { name: button, exact: true }) });
  const registration = formOf('核定历史生产');
  const additional = registration.getByRole('checkbox', { name: /已核实这是额外实际生产/ });
  await formOf('确认已计入后续登记').getByLabel('核对依据').fill('先核对是否已计入新版');
  await formOf('记录未生产依据').getByLabel('核对依据').fill('先核对是否没有开机');
  await registration.getByLabel('完成数量', { exact: true }).fill('1990');
  await registration.getByLabel('实际生产日期', { exact: true }).fill('2026-11-13');
  await registration.getByLabel('验收款1', { exact: true }).fill('980');
  await registration.getByLabel('验收款2', { exact: true }).fill('1010');
  await registration.getByLabel('核定或补登记说明').fill('原始记录显示旧版另做过 1990 个');
  await registration.getByRole('button', { name: '核定历史生产' }).click();
  await expect(job.getByText(/历史生产待核对：后续 v2 已有生产/)).toBeVisible();
  await expect(registration.getByRole('button', { name: '核定历史生产' })).toBeEnabled();
  await expect(registration.getByLabel('完成数量', { exact: true })).toHaveValue('1990');
  await expect(registration.getByLabel('实际生产日期', { exact: true })).toHaveValue('2026-11-13');
  await expect(registration.getByLabel('验收款1', { exact: true })).toHaveValue('980');
  await expect(registration.getByLabel('验收款2', { exact: true })).toHaveValue('1010');
  await expect(registration.getByLabel('核定或补登记说明')).toHaveValue('原始记录显示旧版另做过 1990 个');
  await expect(registration.getByRole('status')).toContainText('不能重复计产');
  await expect(additional).not.toBeChecked();
  await expect(formOf('确认已计入后续登记').getByLabel('核对依据')).toHaveValue('先核对是否已计入新版');
  await expect(formOf('记录未生产依据').getByLabel('核对依据')).toHaveValue('先核对是否没有开机');
  expect(await facts(oldId)).toMatchObject({ status: 'CANCELLED', total: null, review: 'CONFLICT', wages: 0 });

  await additional.click();
  await registration.getByRole('button', { name: '核定历史生产' }).click();
  await expect(job.getByText('已登记完成', { exact: true })).toBeVisible();
  const saved = await facts(oldId);
  expect(saved).toMatchObject({ status: 'COMPLETED', total: '1990', day: '2026-11-13', review: 'RESOLVED', wages: 1 });
  expect(Object.values(saved.items!).map(Number).sort()).toEqual([1010, 980].sort());
  expect(await facts(nextId)).toEqual(next);
  expect(errors).toEqual([]);
});

test('记录未生产依据没有保存成功时，填写的依据和勾选都保留', async ({ page }) => {
  test.setTimeout(120_000);
  const { orderId, jobId } = prepareAssignedProduction<{ orderId: string; jobId: string }>(`
    const worker = await facts.newWorker('未生产核实师傅');
    const released = await facts.releasedStyles([{ worker, foilColors: ['亚金'] }], '2026-11-12');
    return { orderId: released.orderId, jobId: released.jobs[0].id };
  `);
  await login(page, { from: `/orders/${orderId}#detail-production-records` });
  const form = page.locator(`[id="production-job-${jobId}"]`).locator('form').filter({ has: page.getByRole('button', { name: '记录未生产依据' }) });
  await form.getByLabel('核对依据').fill('车间确认没有开机');
  await form.getByRole('checkbox', { name: '已核实该次任务没有实际生产' }).click();
  // 页面打开后任务被更新，本次提交会被拒绝。
  await withDb(db => db.query('UPDATE "ProductionJob" SET revision = revision + 1 WHERE id=$1', [jobId]));
  await form.getByRole('button', { name: '记录未生产依据' }).click();
  await expect(form.getByRole('status')).toContainText('刷新');
  await expect(form.getByLabel('核对依据')).toHaveValue('车间确认没有开机');
  await expect(form.getByRole('checkbox', { name: '已核实该次任务没有实际生产' })).toBeChecked();
});

test('数据库连接全部占用时提示师傅稍后重试，填写内容保留，恢复后可再次提交', async ({ page, browser }) => {
  test.setTimeout(150_000);
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  const { jobId, workerId } = prepareAssignedProduction<{ jobId: string; workerId: string }>(`
    const worker = await facts.newWorker('繁忙重试师傅');
    const released = await facts.releasedStyles([{ worker, foilColors: ['亚金'] }], '2026-11-12');
    return { jobId: released.jobs[0].id, workerId: worker.id };
  `);
  const username = await withDb(async db => (await db.query<{ username: string }>(
    'UPDATE "User" SET password=(SELECT password FROM "User" WHERE username=$2) WHERE id=$1 RETURNING username', [workerId, E2E_USERS.workerHandPress.username])).rows[0].username);
  const job = () => withDb(async db => (await db.query<{ status: string; requested: string | null; revision: number }>(
    'SELECT status::text, "requestedQty"::int::text AS requested, revision FROM "ProductionJob" WHERE id=$1', [jobId])).rows[0]);

  const catalog = '/owner/rules/crafts';
  const admin = await browser.newContext();
  try {
    const adminPage = await admin.newPage();
    await login(adminPage, { from: catalog });
    await expect(adminPage.getByRole('heading', { name: '建单工艺目录', exact: true })).toBeVisible();
    await login(page, { from: `/worker/tasks/${jobId}`, username, password: E2E_PASSWORD });
    await page.getByText('实际数量与计划不一致？上报数量').click();
    await page.getByLabel('实际完成数量').fill('990');
    await page.getByLabel('数量修改原因').fill('核实后少十个');
    const before = await job();

    // 锁住工艺表后同时打开工艺目录，查询会停在等待锁上，直到占满应用的连接池。
    const poolSize = Number(process.env.DATABASE_POOL_MAX ?? 25);
    let waiting: Promise<unknown> = Promise.resolve();
    await withDb(async locker => {
      await locker.query('BEGIN');
      await locker.query('LOCK TABLE "Craft" IN ACCESS EXCLUSIVE MODE');
      try {
        waiting = Promise.allSettled(Array.from({ length: poolSize * 2 }, () => admin.request.get(catalog)));
        await expect.poll(() => withDb(async db => (await db.query<{ count: number }>(
          `SELECT count(*)::int AS count FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock'`)).rows[0].count),
        { timeout: 30_000 }).toBe(poolSize);

        await page.getByRole('button', { name: '提交数量审批', exact: true }).click();
        await expect(page.getByText('系统繁忙，请稍后重试', { exact: true })).toBeVisible({ timeout: 30_000 });
      } finally {
        await locker.query('ROLLBACK');
      }
    });
    await waiting;
    expect(await job()).toEqual(before);
    await expect(page.getByLabel('实际完成数量')).toHaveValue('990');
    await expect(page.getByLabel('数量修改原因')).toHaveValue('核实后少十个');

    await page.getByRole('button', { name: '提交数量审批', exact: true }).click();
    await expect.poll(job).toMatchObject({ status: 'REQUESTED', requested: '990' });
    expect(errors).toEqual([]);
  } finally {
    await admin.close();
  }
});

test('师傅上报数量没有提交成功时，填写的数量和原因都保留', async ({ page }) => {
  test.setTimeout(120_000);
  const { jobId, workerId } = prepareAssignedProduction<{ jobId: string; workerId: string }>(`
    const worker = await facts.newWorker('数量上报师傅');
    const released = await facts.releasedStyles([{ worker, foilColors: ['亚金'] }], '2026-11-12');
    return { jobId: released.jobs[0].id, workerId: worker.id };
  `);
  const username = await withDb(async db => (await db.query<{ username: string }>(
    'UPDATE "User" SET password=(SELECT password FROM "User" WHERE username=$2) WHERE id=$1 RETURNING username', [workerId, E2E_USERS.workerHandPress.username])).rows[0].username);
  await login(page, { from: `/worker/tasks/${jobId}`, username, password: E2E_PASSWORD });
  await page.getByText('实际数量与计划不一致？上报数量').click();
  await page.getByLabel('实际完成数量').fill('990');
  await page.getByLabel('数量修改原因').fill('核实后少十个');
  // 页面打开后任务被更新，本次提交会被拒绝。
  await withDb(db => db.query('UPDATE "ProductionJob" SET revision = revision + 1 WHERE id=$1', [jobId]));
  await page.getByRole('button', { name: '提交数量审批', exact: true }).click();
  await expect(page.getByRole('status').filter({ hasText: '刷新' })).toBeVisible();
  await expect(page.getByLabel('实际完成数量')).toHaveValue('990');
  await expect(page.getByLabel('数量修改原因')).toHaveValue('核实后少十个');
});

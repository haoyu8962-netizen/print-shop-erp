import { randomUUID } from 'node:crypto';
import AxeBuilder from '@axe-core/playwright';
import { expect, test } from '@playwright/test';
import { prepareAssignedProduction } from './_assigned-production';
import { login, withDb } from './_helpers';
import { expectReadableAcrossThemes } from './_viewport-themes';
import { failSettlementsAfter } from '../../lib/salary/__tests__/fixtures/settlement-fault';

const settlementsOf = (workerIds: string[]) => withDb(async (db) => (await db.query<{ worker: string; payable: string }>(
  'SELECT "reporterId" AS worker, "payableAmount"::text AS payable FROM "PieceworkSettlement" WHERE "reporterId" = ANY($1::text[]) ORDER BY "payableAmount"', [workerIds])).rows);

test('确认框打开后工资或考勤有变化时不锁定，核对最新金额后才能锁定', async ({ page }) => {
  test.setTimeout(240_000);
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const day = '2026-11-25';
  const row = prepareAssignedProduction<{ workerId: string; jobId: string }>(`
    const worker = await facts.newWorker('核对金额师傅');
    await facts.attendance(worker.id, '${day}');
    const { jobs: [job] } = await facts.releasedOrder([worker], '${day}');
    await db.productionJob.update({ where: { id: job.id }, data: { manualPricing: true } });
    return { workerId: worker.id, jobId: job.id };`);
  await login(page, { from: `/owner/salary/piecework?date=${day}` });
  const candidate = page.locator('tr').filter({ hasText: row.workerId });
  const dialog = page.getByRole('alertdialog');
  const confirm = dialog.getByRole('button', { name: '锁定结算', exact: true });
  await candidate.getByRole('button', { name: '锁定结算', exact: true }).click();
  await expect(dialog).toContainText('100.00');

  // 另一位管理员补登记前日生产，并核定提成 285 元。
  prepareAssignedProduction(`
    const { allocateProductionWages } = require('./lib/salary/production-wages.ts');
    await facts.register('${row.jobId}', 'BACKFILL', '${day}');
    const wage = await db.productionWage.findFirstOrThrow({ where: { jobId: '${row.jobId}' } });
    await allocateProductionWages({ jobId: '${row.jobId}', requestKey: 'e2e-preview-' + wage.id, reason: '核对本次提成', allocations: [{ workerId: '${row.workerId}', amount: '285', expectedRevision: wage.revision }] }, facts.admin);
    return {};`);
  await confirm.click();
  const notice = candidate.locator('[data-slot="action-notice"]');
  await expect(notice).toContainText('请核对页面上的最新金额后重新锁定');
  expect(await settlementsOf([row.workerId])).toEqual([]);
  await expect(candidate).toContainText('285.00');

  // 只改考勤、应发金额不变时，同样需要重新核对。
  await candidate.getByRole('button', { name: '锁定结算', exact: true }).click();
  await expect(dialog).toContainText('285.00');
  await withDb((db) => db.query('UPDATE "Attendance" SET "workUnits" = 1, "normalHours" = 8 WHERE "workerId" = $1', [row.workerId]));
  const answered = page.waitForResponse((response) => response.request().method() === 'POST' && response.url().includes('/owner/salary/piecework'));
  await confirm.click();
  // 提交期间不显示上一次的提示，收到响应后再出现的提示属于本次提交。
  await answered;
  await expect(dialog).toHaveCount(0);
  await expect(notice).toContainText('请核对页面上的最新金额后重新锁定');
  expect(await settlementsOf([row.workerId])).toEqual([]);

  await candidate.getByRole('button', { name: '锁定结算', exact: true }).click();
  await expect(dialog).toContainText('285.00');
  await confirm.click();
  await expect(page.getByRole('status', { name: '计件结算已锁定' })).toBeVisible();
  expect(await settlementsOf([row.workerId])).toEqual([{ worker: row.workerId, payable: '285.00' }]);
  expect(errors).toEqual([]);
});

test('批量锁定部分成功时列出已锁定和未锁定的师傅，并更新列表', async ({ page }) => {
  test.setTimeout(180_000);
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const day = '2026-11-24';
  const suffix = randomUUID().slice(0, 8);
  const names = { ready: `出勤师傅${suffix}`, pending: `待补价师傅${suffix}` };
  const row = prepareAssignedProduction<{ ready: string; pending: string }>(`
    const ready = await facts.newWorker('${names.ready}');
    await facts.attendance(ready.id, '${day}');
    const pending = await facts.newWorker('${names.pending}');
    const { jobs: [job] } = await facts.releasedOrder([pending], '${day}');
    await db.productionJob.update({ where: { id: job.id }, data: { manualPricing: true } });
    await facts.register(job.id, 'BACKFILL', '${day}');
    return { ready: ready.id, pending: pending.id };`);
  await login(page, { from: `/owner/salary/piecework?date=${day}` });
  const candidates = page.getByRole('region', { name: '待锁定报工明细' });
  await expect(candidates).toContainText(names.ready);
  await page.getByRole('button', { name: /^锁定当日全部/ }).click();
  await page.getByRole('alertdialog').getByRole('button', { name: '确认批量锁定', exact: true }).click();

  const notice = page.locator('[data-slot="action-notice"]').filter({ hasText: names.pending });
  await expect(notice).toContainText('部分师傅未锁定');
  await expect(notice).toContainText(`本次已锁定 1 人：${names.ready}`);
  await expect(notice).toContainText(`${names.pending}：存在待补录提成，请先在工单详情补录`);
  await expect(candidates).not.toContainText(names.ready);
  await expect(candidates).toContainText(names.pending);
  await expect(page.getByRole('region', { name: '已锁定计件结算' })).toContainText(names.ready);
  expect(await settlementsOf([row.ready, row.pending])).toEqual([{ worker: row.ready, payable: '100.00' }]);
  expect((await new AxeBuilder({ page }).include('main').analyze()).violations).toEqual([]);

  // 没有新锁定的师傅时，仍给出原因，不显示为部分成功。
  await page.getByRole('button', { name: /^锁定当日全部/ }).click();
  await page.getByRole('alertdialog').getByRole('button', { name: '确认批量锁定', exact: true }).click();
  await expect(notice).toContainText('批量锁定失败');
  await expect(notice).not.toContainText(names.ready);
  expect(errors).toEqual([]);
});

test('批量锁定中途系统出错时留在当前页面，列出已锁定的师傅和剩余人数，再次锁定补齐', async ({ page }) => {
  test.setTimeout(240_000);
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const day = '2026-11-06';
  const suffix = randomUUID().slice(0, 8);
  const { workers } = prepareAssignedProduction<{ workers: Array<{ id: string; name: string }> }>(`
    const workers = [];
    for (const name of ['甲', '乙', '丙'].map(mark => mark + '师傅${suffix}')) {
      const worker = await facts.newWorker(name);
      await facts.attendance(worker.id, '${day}');
      workers.push({ id: worker.id, name });
    }
    return { workers };`);
  const ids = workers.map((worker) => worker.id);
  const nameOf = (id: string) => workers.find((worker) => worker.id === id)!.name;
  const runSql = (sql: string) => withDb((db) => db.query(sql));
  await login(page, { from: `/owner/salary/piecework?date=${day}` });
  const candidates = page.getByRole('region', { name: '待锁定报工明细' });
  for (const worker of workers) await expect(candidates).toContainText(worker.name);
  const lockAll = async (count: number) => {
    await page.getByRole('button', { name: `锁定当日全部（${count} 人）`, exact: true }).click();
    await page.getByRole('alertdialog').getByRole('button', { name: '确认批量锁定', exact: true }).click();
    // 等确认框完全关闭再继续：后面的明暗主题检查会切换“减少动态效果”，
    // 若此时关闭过渡还没结束，过渡被取消，遮罩会一直留着挡住下一次点击。
    await expect(page.locator('[data-slot="alert-dialog-overlay"]')).toHaveCount(0, { timeout: 30_000 });
  };
  const notice = page.locator('main [data-slot="action-notice"]');

  // 第一位师傅就出错：没有人锁定，提示仍说明原因和下一步。
  const restoreFirst = await failSettlementsAfter(runSql, ids, 0);
  try {
    await lockAll(3);
    await expect(notice).toContainText('批量锁定失败');
    await expect(notice).toContainText(/处理[甲乙丙]师傅.{8}时系统出错，其后 2 人尚未处理/);
    expect(await settlementsOf(ids)).toEqual([]);
  } finally { await restoreFirst(); }

  const restore = await failSettlementsAfter(runSql, ids, 1);
  try {
    await lockAll(3);
    await expect(notice).toContainText('部分师傅未锁定');
    const [saved, ...others] = await settlementsOf(ids);
    expect(others).toEqual([]);
    await expect(notice).toContainText(`本次已锁定 1 人：${nameOf(saved!.worker)}`);
    await expect(notice).toContainText(/处理[甲乙丙]师傅.{8}时系统出错，其后 1 人尚未处理。请核对下方列表后再次锁定/);
    await expect(page.getByRole('region', { name: '已锁定计件结算' })).toContainText(nameOf(saved!.worker));
    await expect(candidates).not.toContainText(nameOf(saved!.worker));
    await expectReadableAcrossThemes(page, 'main', 'settlement-interrupted');
  } finally { await restore(); }

  await lockAll(2);
  await expect(page.locator('[data-slot="receipt-notice"]')).toContainText('本次新锁定 2 人');
  expect((await settlementsOf(ids)).map((row) => row.payable)).toEqual(['100.00', '100.00', '100.00']);
  expect(errors).toEqual([]);
});

test('薪资总览的今日卡片计入今天锁定的以前工作日工资，发放后只减少未发金额', async ({ page }) => {
  test.setTimeout(180_000);
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const day = '2026-11-08';
  const { workerId } = prepareAssignedProduction<{ workerId: string }>(`
    const worker = await facts.newWorker('总览核对师傅');
    await facts.attendance(worker.id, '${day}');
    return { workerId: worker.id };`);
  const card = (label: string) => page.locator('[data-slot="dashboard-kpi"]').filter({ has: page.getByText(label, { exact: true }) });
  const overview = async () => {
    await page.goto('/owner/salary');
    const amount = async (label: string) => Math.round(Number(/¥\s*([\d,]+\.\d{2})/.exec(await card(label).innerText())![1]!.replaceAll(',', '')) * 100);
    return { count: Number(/(\d+) 条/.exec(await card('今日已锁定').innerText())![1]), locked: await amount('今日已锁定'),
      unpaid: await amount('今日未发'), allUnpaid: await amount('累计未发（所有日期）') };
  };
  await login(page, { from: '/owner/salary' });
  await expect(card('今日已锁定')).toBeVisible();
  const before = await overview();

  await page.goto(`/owner/salary/piecework?date=${day}`);
  await page.locator('tr').filter({ hasText: workerId }).getByRole('button', { name: '锁定结算', exact: true }).click();
  await page.getByRole('alertdialog').getByRole('button', { name: '锁定结算', exact: true }).click();
  await expect(page.getByRole('status', { name: '计件结算已锁定' })).toBeVisible();
  expect(await settlementsOf([workerId])).toEqual([{ worker: workerId, payable: '100.00' }]);
  expect(await overview()).toEqual({ count: before.count + 1, locked: before.locked + 10_000, unpaid: before.unpaid + 10_000, allUnpaid: before.allUnpaid + 10_000 });
  await expect(card('今日已锁定')).toContainText('按锁定时间，含以前工作日');
  await expectReadableAcrossThemes(page, 'main', 'salary-overview');

  const settlementId = await withDb(async (db) => (await db.query<{ id: string }>('SELECT id FROM "PieceworkSettlement" WHERE "reporterId" = $1', [workerId])).rows[0]!.id);
  await page.goto(`/owner/salary/piecework/${settlementId}`);
  await page.getByRole('button', { name: '标记已发', exact: true }).click();
  await page.getByRole('alertdialog').getByRole('button', { name: '标记已发', exact: true }).click();
  await expect(page.getByRole('main').getByText('发放时间', { exact: true })).toBeVisible();
  await expect(page.getByRole('main').getByText('已发放', { exact: true }).first()).toBeVisible();
  expect(await overview()).toEqual({ ...before, count: before.count + 1, locked: before.locked + 10_000 });
  expect(errors).toEqual([]);
});

import { expect, test, type Page } from '@playwright/test';
import { formatYmd } from '../../lib/format/dates';
import { E2E_PASSWORD, login } from './_helpers';
import { expectReadableAcrossThemes } from './_viewport-themes';
import { archiveHourlyPayroll, salaryLedger, seedSalaryLedgerFixture, withLedgerDb } from './release-ledger-fixtures';

type Fixture = Awaited<ReturnType<typeof seedSalaryLedgerFixture>>;

async function attendancePanel(page: Page, fixture: Fixture) {
  await page.goto(`/foreman/attendance?month=${fixture.month}&workerId=${fixture.worker.id}`);
  const panel = page.locator('details').filter({ hasText: `${fixture.worker.name} ${formatYmd(fixture.date)}` });
  await panel.locator('summary').click();
  await expect(panel.getByRole('button', { name: '保存', exact: true })).toBeVisible();
  return panel;
}

test('打包考勤录入走真实管理页面，历史时薪月结存档月份的考勤冻结且存档只读', async ({ page }) => {
  test.setTimeout(150_000);
  const fixture = await seedSalaryLedgerFixture();
  test.info().annotations.push({ type: 'data-residue', description: `Archived payroll and attendance retained: ${fixture.worker.id}/${fixture.month}` });
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await login(page, { username: fixture.admin.username, password: E2E_PASSWORD,
    from: `/foreman/attendance?month=2026-13&workerId=${fixture.worker.id}` });
  await expect(page.getByRole('alert').filter({ hasText: '月份无效，当前显示本月考勤' })).toBeVisible();

  let panel = await attendancePanel(page, fixture);
  await panel.getByLabel('正常工时', { exact: true }).fill('8');
  await panel.getByLabel('加班工时', { exact: true }).fill('2');
  await panel.getByRole('button', { name: '保存', exact: true }).click();
  await expect(panel.getByRole('status')).toContainText(`已保存 ${formatYmd(fixture.date)} 的考勤`);
  let ledger = await salaryLedger(fixture.worker.id, fixture.month);
  expect(ledger.attendance).toHaveLength(1);
  expect(ledger.attendance[0]).toMatchObject({ normalHours: '8.00', otHours: '2.00',
    roleSnapshot: 'WORKER', workerTypeSnapshot: 'PACKER', identitySnapshotVerified: true });
  const attendanceId = ledger.attendance[0]!.id;
  panel = await attendancePanel(page, fixture);
  await panel.getByRole('button', { name: '保存', exact: true }).click();
  await expect(panel.getByRole('status')).toContainText(`已保存 ${formatYmd(fixture.date)} 的考勤`);
  ledger = await salaryLedger(fixture.worker.id, fixture.month);
  expect(ledger.attendance).toHaveLength(1);
  expect(ledger.attendance[0]!.id).toBe(attendanceId);
  expect(ledger.payroll).toEqual([]);

  await archiveHourlyPayroll(fixture.worker.id, fixture.month);
  const archived = await salaryLedger(fixture.worker.id, fixture.month);
  expect(archived.payroll).toHaveLength(1);

  panel = await attendancePanel(page, fixture);
  await panel.getByLabel('正常工时', { exact: true }).fill('9');
  await panel.getByRole('button', { name: '保存', exact: true }).click();
  await expect(panel.getByRole('alert')).toContainText('考勤已冻结，不能修改');
  expect(await salaryLedger(fixture.worker.id, fixture.month)).toEqual(archived);

  await page.goto(`/owner/salary/hourly?month=${fixture.month}&workerId=${fixture.worker.id}`);
  const row = page.getByRole('region', { name: '时薪月结列表' }).getByRole('row').filter({ hasText: fixture.worker.name });
  await expect(row).toContainText('110.00');
  await expect(row).toContainText('已发');
  await expect(page.getByRole('button', { name: /重算|标记已发/ })).toHaveCount(0);
  expect(await salaryLedger(fixture.worker.id, fixture.month)).toEqual(archived);
  expect(errors).toEqual([]);
});

/** 用例期间把标准工时段换成指定内容，返回恢复原规则的函数。 */
async function useWorkHours(ruleValue: object) {
  const where = `"ruleType"='WORKER_HOURLY' AND "ruleKey"='WORK_HOURS' AND "effectiveFrom"<=now() AT TIME ZONE 'UTC' AND ("effectiveTo" IS NULL OR "effectiveTo">now() AT TIME ZONE 'UTC')`;
  const original = await withLedgerDb(async (db) => (await db.query<{ id: string; ruleValue: object }>(`SELECT id,"ruleValue" FROM "SalaryRule" WHERE ${where}`)).rows);
  const save = (id: string, value: object) => withLedgerDb((db) => db.query('UPDATE "SalaryRule" SET "ruleValue"=$2::jsonb WHERE id=$1', [id, JSON.stringify(value)]));
  expect(original).not.toEqual([]);
  for (const rule of original) await save(rule.id, ruleValue);
  return async () => { for (const rule of original) await save(rule.id, rule.ruleValue); };
}

test('工时段精确到分钟时，快速填全勤可以直接保存；工时写法不对时用中文指出', async ({ page }) => {
  test.setTimeout(120_000);
  const fixture = await seedSalaryLedgerFixture();
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const restore = await useWorkHours({ morning: { start: '08:10', end: '12:00' }, afternoon: { start: '13:30', end: '17:30' }, otStart: '18:00' });
  try {
    await login(page, { username: fixture.admin.username, password: E2E_PASSWORD, from: '/foreman/attendance' });
    const panel = await attendancePanel(page, fixture);
    // 出错后提示文字也在标签内，按开头匹配。
    const normal = panel.getByRole('spinbutton', { name: /^正常工时/ });
    await panel.getByRole('button', { name: /快速填/ }).click();
    await expect(normal).toHaveValue('7.83');
    await panel.getByRole('button', { name: '保存', exact: true }).click();
    await expect(panel.getByRole('status')).toContainText(`已保存 ${formatYmd(fixture.date)} 的考勤`);
    const saved = await salaryLedger(fixture.worker.id, fixture.month);
    expect(saved.attendance).toMatchObject([{ normalHours: '7.83', otHours: '0.00', workUnits: '1.0' }]);

    await normal.fill('7.833');
    await panel.getByRole('button', { name: '保存', exact: true }).click();
    await expect(panel.getByRole('alert')).toContainText('正常工时请填 0 到 24 之间的数字，最多两位小数');
    await expect(normal).toHaveValue('7.833');
    await expect(normal).toHaveAttribute('aria-invalid', 'true');
    expect(await salaryLedger(fixture.worker.id, fixture.month)).toEqual(saved);
    await expectReadableAcrossThemes(page, 'details[open]', 'attendance-hours-error');
  } finally { await restore(); }
  expect(errors).toEqual([]);
});

test('把请假改成 0 天后，保存和再次打开都不再带原来的请假类型', async ({ page }) => {
  test.setTimeout(120_000);
  const fixture = await seedSalaryLedgerFixture();
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const leaveFacts = () => withLedgerDb(async (db) => (await db.query(
    'SELECT "workUnits"::text,"leaveUnits"::text,"leaveType" FROM "Attendance" WHERE "workerId"=$1', [fixture.worker.id])).rows);
  await login(page, { username: fixture.admin.username, password: E2E_PASSWORD, from: '/foreman/attendance' });
  let panel = await attendancePanel(page, fixture);
  const save = async () => {
    await panel.getByRole('button', { name: '保存', exact: true }).click();
    await expect(panel.getByRole('status')).toContainText(`已保存 ${formatYmd(fixture.date)} 的考勤`);
  };
  await panel.getByLabel('实际上班', { exact: true }).selectOption('0');
  await panel.getByLabel('请假', { exact: true }).selectOption('1');
  await panel.getByLabel('请假类型', { exact: true }).fill('病假');
  await save();
  expect(await leaveFacts()).toEqual([{ workUnits: '0.0', leaveUnits: '1.0', leaveType: '病假' }]);

  panel = await attendancePanel(page, fixture);
  await expect(panel.getByLabel('请假类型', { exact: true })).toHaveValue('病假');
  await panel.getByLabel('请假', { exact: true }).selectOption('0');
  await panel.getByLabel('实际上班', { exact: true }).selectOption('1');
  await save();
  expect(await leaveFacts()).toEqual([{ workUnits: '1.0', leaveUnits: '0.0', leaveType: null }]);

  // 旧记录可能留有 0 天请假的类型，再次选择请假时同样不带出。
  await withLedgerDb((db) => db.query(`UPDATE "Attendance" SET "leaveType"='病假' WHERE "workerId"=$1`, [fixture.worker.id]));
  panel = await attendancePanel(page, fixture);
  await panel.getByLabel('实际上班', { exact: true }).selectOption('0.5');
  await panel.getByLabel('请假', { exact: true }).selectOption('0.5');
  await expect(panel.getByLabel('请假类型', { exact: true })).toHaveValue('');
  await panel.getByLabel('请假类型', { exact: true }).fill('事假');
  await save();
  expect(await leaveFacts()).toEqual([{ workUnits: '0.5', leaveUnits: '0.5', leaveType: '事假' }]);
  expect(errors).toEqual([]);
});

test('开机师傅可从历史工资档案查阅调岗前的打包时薪', async ({ page }) => {
  const fixture = await seedSalaryLedgerFixture();
  await archiveHourlyPayroll(fixture.worker.id, fixture.month);
  await withLedgerDb(db => db.query(`UPDATE "User" SET "workerType"='MACHINE',"machineType"='HAND_PRESS' WHERE id=$1`, [fixture.worker.id]));
  const archived = await salaryLedger(fixture.worker.id, fixture.month);
  await login(page, { username: fixture.worker.username, password: E2E_PASSWORD, from: '/worker/salary?view=history' });
  await expect(page.getByRole('heading', { name: '历史日薪档案' })).toBeVisible();
  await page.getByRole('link', { name: '历史时薪', exact: true }).click();
  await page.getByRole('link').filter({ hasText: fixture.month }).click();
  await expect(page.getByRole('heading', { name: `${fixture.month} 工资明细` })).toBeVisible();
  await page.reload();
  await expect(page.getByText('实发工资', { exact: true })).toBeVisible();
  await page.getByRole('link', { name: '返回历史打包时薪档案' }).click();
  await expect(page.getByRole('heading', { name: '历史打包时薪档案' })).toBeVisible();
  expect(await salaryLedger(fixture.worker.id, fixture.month)).toEqual(archived);
});

import { randomUUID } from 'node:crypto';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { login, withDb } from './_helpers';

const setupFee = /^局部 \d+ 个及以上装版费/;

function collectPageErrors(page: Page) {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  return errors;
}

async function openDraft(section: Locator) {
  await expect(section).toBeVisible();
  const create = section.getByRole('button', { name: '新建调价草稿', exact: true });
  if (await create.isVisible()) await create.click();
  await expect(section.getByLabel('调整说明')).toBeVisible();
}

const draftOf = (workerId: string | null) => withDb(async (db) => (await db.query<{ updatedAt: Date; note: string | null; partial: string | null }>(
  `SELECT b."updatedAt", b."publishNote" AS note, (SELECT r.amount::text FROM "PieceworkPriceRule" r WHERE r."priceBookId" = b.id AND r."operationType" = 'PARTIAL') AS partial
     FROM "PieceworkPriceBook" b WHERE b."workerId" IS NOT DISTINCT FROM $1 AND b.status = 'DRAFT'`, [workerId])).rows[0]);

test('统一工价保存失败后保留已改的金额、依据和说明', async ({ page }) => {
  test.setTimeout(120_000);
  const errors = collectPageErrors(page);
  await login(page, { from: '/owner/rules/employee-pay' });
  const section = page.getByRole('region', { name: '计件工价', exact: true });
  await openDraft(section);
  const before = await draftOf(null);
  await section.getByLabel('局部烫金（元/下）').fill('0.0199');
  await section.getByLabel(setupFee).fill('');
  await section.getByLabel('调价依据', { exact: true }).fill('十二月调价通知');
  await section.getByLabel('调整说明').fill('核对装版费');
  await section.getByLabel('生效方式').selectOption('scheduled');
  await section.getByLabel('生效时间').fill('2041-03-01T08:00');
  await section.getByRole('button', { name: '保存草稿', exact: true }).click();

  await expect(section.getByRole('alert')).toBeVisible();
  await expect(section.getByLabel('局部烫金（元/下）')).toHaveValue('0.0199');
  await expect(section.getByLabel(setupFee)).toHaveValue('');
  await expect(section.getByLabel('调价依据', { exact: true })).toHaveValue('十二月调价通知');
  await expect(section.getByLabel('调整说明')).toHaveValue('核对装版费');
  await expect(section.getByLabel('生效方式')).toHaveValue('scheduled');
  await expect(section.getByLabel('生效时间')).toHaveValue('2041-03-01T08:00');
  expect(await draftOf(null)).toEqual(before);
  expect(errors).toEqual([]);
});

test('个人工价保存失败后保留输入，改正后按保存结果更新', async ({ page }) => {
  test.setTimeout(120_000);
  const errors = collectPageErrors(page);
  const workerId = `e2e-wage-form-${randomUUID().slice(0, 12)}`;
  await withDb((db) => db.query(`INSERT INTO "User" (id, username, password, "displayName", role, "workerType", "machineType", "machineCapabilities", "updatedAt")
    SELECT $1::text, $1::text::citext, password, '个人工价师傅', role, "workerType", "machineType", "machineCapabilities", now() FROM "User" WHERE username = 'e2e-worker-hand'`, [workerId]));
  await login(page, { from: `/owner/accounts/${workerId}` });
  const section = page.getByRole('region', { name: '计件工价', exact: true });
  await openDraft(section);
  await section.getByLabel('工价模式', { exact: true }).selectOption('false');
  await section.getByLabel('局部烫金（元/下）').fill('0.0211');
  await section.getByLabel(setupFee).fill('');
  await section.getByLabel('调整说明').fill('个人装版费');
  await section.getByRole('button', { name: '保存草稿', exact: true }).click();

  await expect(section.getByRole('alert')).toBeVisible();
  await expect(section.getByLabel('工价模式', { exact: true })).toHaveValue('false');
  await expect(section.getByLabel('局部烫金（元/下）')).toHaveValue('0.0211');
  await expect(section.getByLabel(setupFee)).toHaveValue('');
  await expect(section.getByLabel('调整说明')).toHaveValue('个人装版费');

  await section.getByLabel(setupFee).fill('6');
  await section.getByRole('button', { name: '保存草稿', exact: true }).click();
  await expect(section.getByRole('status')).toContainText('草稿已保存');
  // 保存后的表单按新草稿显示，没有未保存的修改，可以直接核对发布。
  await expect(section.getByText('请先保存修改再发布。')).toHaveCount(0);
  await expect(section.getByRole('button', { name: '核对并发布', exact: true })).toBeEnabled();
  await expect(section.getByLabel('局部烫金（元/下）')).toHaveValue('0.0211');
  expect(await draftOf(workerId)).toMatchObject({ note: '个人装版费', partial: '0.0211' });
  expect(errors).toEqual([]);
});

test('作息校验失败后保留已改的时间和备注，保存成功后恢复为当前生效的规则', async ({ page }) => {
  test.setTimeout(120_000);
  const errors = collectPageErrors(page);
  // 生效时间取远期，不影响其他用例读取当前作息。
  const effectiveFrom = `2090-01-01T${String(Math.floor(Math.random() * 24)).padStart(2, '0')}:${String(Math.floor(Math.random() * 60)).padStart(2, '0')}`;
  const remark = `作息调整${randomUUID().slice(0, 8)}`;
  const saved = () => withDb(async (db) => (await db.query<{ value: { morning: { end: string }; otStart: string } }>(
    'SELECT "ruleValue" AS value FROM "SalaryRule" WHERE remark = $1', [remark])).rows);
  await login(page, { from: '/owner/rules/employee-pay' });
  const form = page.locator('form').filter({ has: page.getByRole('button', { name: '保存新规则版本', exact: true }) });
  const currentOvertime = await form.getByLabel('加班起点', { exact: true }).inputValue();
  const currentRemark = await form.getByLabel('备注（可选）').inputValue();
  await form.getByLabel('生效时间（上海）').fill(effectiveFrom);
  await form.getByLabel('上午上班').fill('09:00');
  await form.getByLabel('上午下班').fill('08:30');
  await form.getByLabel('加班起点', { exact: true }).fill('19:15');
  await form.getByLabel('备注（可选）').fill(remark);
  await form.getByRole('button', { name: '保存新规则版本', exact: true }).click();

  await expect(form.getByRole('alert')).toContainText('上午下班时间必须晚于上班时间');
  await expect(form.getByLabel('生效时间（上海）')).toHaveValue(effectiveFrom);
  await expect(form.getByLabel('上午上班')).toHaveValue('09:00');
  await expect(form.getByLabel('上午下班')).toHaveValue('08:30');
  await expect(form.getByLabel('加班起点', { exact: true })).toHaveValue('19:15');
  await expect(form.getByLabel('备注（可选）')).toHaveValue(remark);
  expect(await saved()).toEqual([]);

  await form.getByLabel('上午下班').fill('11:45');
  await form.getByRole('button', { name: '保存新规则版本', exact: true }).click();
  await expect(form.getByRole('status')).toContainText('工资规则新版本已保存');
  expect((await saved()).map((row) => [row.value.morning.end, row.value.otStart])).toEqual([['11:45', '19:15']]);
  await expect(form.getByLabel('加班起点', { exact: true })).toHaveValue(currentOvertime);
  await expect(form.getByLabel('备注（可选）')).toHaveValue(currentRemark);
  expect(errors).toEqual([]);
});

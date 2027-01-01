import { expect, test, type Page } from '@playwright/test';
import { assertActivatedE2eDatabase } from '../../scripts/lib/e2e-environment';
import { ADMIN_PASSWORD, ADMIN_USERNAME, login, uniqueSuffix, withDb } from './_helpers';

// 账号、产品、通知目标和通知规则保存未通过时，页面上其他已填内容保持不变，改正提示项即可保存。

const RULE_EVENT = 'OUTSOURCE_OVERDUE';

async function signIn(page: Page, from: string) {
  await login(page, { from, username: ADMIN_USERNAME, password: ADMIN_PASSWORD });
}

test.beforeAll(() => {
  assertActivatedE2eDatabase();
});

test('新建账号用户名不合格时，姓名、电话和角色保持已填内容，改正后保存', async ({ page }) => {
  const suffix = uniqueSuffix();
  const displayName = `保留姓名${suffix}`;
  await signIn(page, '/owner/accounts/new');
  const username = page.getByLabel('用户名', { exact: true });
  const name = page.getByLabel('姓名', { exact: true });
  const phone = page.getByLabel('电话（选填）', { exact: true });
  const role = page.getByLabel('角色', { exact: true });
  await username.fill('ab');
  await page.getByLabel('初始密码', { exact: true }).fill('E2e-keep-input-only');
  await name.fill(displayName);
  await phone.fill('13800004321');
  await role.selectOption('SALES');
  await page.getByRole('button', { name: '创建账号', exact: true }).click();

  await expect(username).toHaveAttribute('aria-invalid', 'true');
  await expect(username).toHaveValue('ab');
  await expect(name).toHaveValue(displayName);
  await expect(phone).toHaveValue('13800004321');
  await expect(role).toHaveValue('SALES');

  await username.fill(`e2e-keep-${suffix}`);
  await page.getByRole('button', { name: '创建账号', exact: true }).click();
  await expect(page).not.toHaveURL(/\/owner\/accounts\/new$/);
  await expect.poll(() => withDb(async (db) => (await db.query(
    'SELECT "displayName", phone, role::text AS role FROM "User" WHERE username = $1', [`e2e-keep-${suffix}`])).rows))
    .toEqual([{ displayName, phone: '13800004321', role: 'SALES' }]);
});

test('新建产品缺少名称时，规格和纸张保持已填内容，补上名称后保存', async ({ page }) => {
  const suffix = uniqueSuffix();
  const productName = `保留产品${suffix}`;
  const specification = `中号${suffix}`;
  await signIn(page, '/owner/rules/product-categories/items/new');
  const name = page.getByLabel('产品名称', { exact: true });
  const spec = page.getByLabel('规格（选填）', { exact: true });
  const paper = page.getByLabel('纸张（选填）', { exact: true });
  await spec.fill(specification);
  await paper.fill('触感纸');
  await page.getByRole('button', { name: '创建产品', exact: true }).click();

  await expect(name).toHaveAttribute('aria-invalid', 'true');
  await expect(spec).toHaveValue(specification);
  await expect(paper).toHaveValue('触感纸');

  await name.fill(productName);
  await page.getByRole('button', { name: '创建产品', exact: true }).click();
  await expect(page).not.toHaveURL(/\/new$/);
  await expect.poll(() => withDb(async (db) => (await db.query(
    'SELECT specification, "paperType" FROM "Product" WHERE name = $1', [productName])).rows))
    .toEqual([{ specification, paperType: '触感纸' }]);
});

test('新建通知目标标识含大写字母时，标识和名称保持已填内容，改正后保存', async ({ page }) => {
  const suffix = uniqueSuffix().replace(/-/g, '_');
  const channelName = `保留目标 ${suffix}`;
  await signIn(page, '/owner/notifications/channels/new');
  const key = page.getByRole('textbox', { name: '通知目标标识' });
  const name = page.getByRole('textbox', { name: '通知目标名称' });
  const submit = page.getByRole('button', { name: '创建通知目标', exact: true });
  await key.fill(`Demo_${suffix}`);
  await name.fill(channelName);
  await submit.click();

  await expect(key).toHaveAttribute('aria-invalid', 'true');
  await expect(key).toHaveValue(`Demo_${suffix}`);
  await expect(name).toHaveValue(channelName);

  await key.fill(`demo_${suffix}`);
  await submit.click();
  await expect(page).toHaveURL(/\/owner\/notifications($|\?)/);
  expect(await withDb(async (db) => (await db.query(
    'SELECT "channelKey", "channelName" FROM "NotificationChannel" WHERE "channelKey" ILIKE $1', [`demo_${suffix}`])).rows))
    .toEqual([{ channelKey: `demo_${suffix}`, channelName }]);
});

test.describe('通知规则', () => {
  type SavedRule = { channelIds: string[]; messageTemplate: string; isActive: boolean };
  let original: SavedRule;
  const readRule = () => withDb(async (db) => (await db.query<SavedRule>(
    'SELECT "channelIds", "messageTemplate", "isActive" FROM "NotificationRule" WHERE "eventType" = $1',
    [RULE_EVENT])).rows[0]!);
  const writeRule = (rule: SavedRule) => withDb((db) => db.query(
    `UPDATE "NotificationRule" SET "channelIds" = $2, "messageTemplate" = $3, "isActive" = $4,
            "updatedAt" = GREATEST(now() AT TIME ZONE 'UTC', "updatedAt" + interval '1 millisecond')
      WHERE "eventType" = $1`,
    [RULE_EVENT, rule.channelIds, rule.messageTemplate, rule.isActive]));

  test.beforeAll(async () => {
    original = await readRule();
  });
  test.afterEach(async () => {
    await writeRule(original);
  });

  test('启用规则但没有选群时，已改的模板和启用状态保持页面内容', async ({ page }) => {
    await writeRule({ channelIds: [], messageTemplate: '外协超期 {supplierName}', isActive: false });
    await signIn(page, `/owner/notifications/rules/${RULE_EVENT}`);
    const enabled = page.getByRole('checkbox', { name: '启用此规则' });
    // 复选框的名称由页面脚本关联；关联完成说明页面已可操作。
    await expect(enabled).toHaveAttribute('aria-labelledby', /.+/);
    const template = page.getByRole('textbox', { name: '消息模板（Markdown）' });
    await template.fill('外协超期：{supplierName}，请尽快催货');
    await enabled.setChecked(true);
    await page.getByRole('button', { name: '保存修改', exact: true }).click();

    await expect(page.locator('form')).toContainText('启用规则时必须至少选择 1 个群');
    await expect(template).toHaveValue('外协超期：{supplierName}，请尽快催货');
    await expect(enabled).toBeChecked();
    expect(await readRule()).toEqual({ channelIds: [], messageTemplate: '外协超期 {supplierName}', isActive: false });

    await enabled.setChecked(false);
    await page.getByRole('button', { name: '保存修改', exact: true }).click();
    await expect(page).toHaveURL(/\/owner\/notifications($|\?)/);
    expect(await readRule()).toEqual({
      channelIds: [], messageTemplate: '外协超期：{supplierName}，请尽快催货', isActive: false,
    });
  });
});

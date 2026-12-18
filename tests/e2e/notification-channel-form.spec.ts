import { expect, test } from '@playwright/test';
import { assertActivatedE2eDatabase } from '../../scripts/lib/e2e-environment';
import { ADMIN_PASSWORD, ADMIN_USERNAME, login, uniqueSuffix, withDb } from './_helpers';

test.beforeAll(() => {
  assertActivatedE2eDatabase();
});

test('新建通知目标时标识重复，提示显示在标识旁并保留已填内容，改正后可以保存', async ({ page }) => {
  const suffix = uniqueSuffix().replace(/-/g, '_');
  const usedKey = `used_${suffix}`;
  const newName = `新排产群 ${suffix}`;
  await withDb((db) => db.query(
    `INSERT INTO "NotificationChannel" (id, "channelKey", "channelName", transport, "isActive", "updatedAt")
     VALUES ($1, $1, $2, 'WECOM_SMART_BOT', false, NOW())`, [usedKey, `原排产群 ${suffix}`]));
  const savedNames = () => withDb(async (db) => (await db.query<{ channelKey: string; channelName: string }>(
    'SELECT "channelKey", "channelName" FROM "NotificationChannel" WHERE "channelKey" LIKE $1 ORDER BY "channelKey"',
    [`%${suffix}`])).rows);

  await login(page, { from: '/owner/notifications/channels/new', username: ADMIN_USERNAME, password: ADMIN_PASSWORD });
  const key = page.getByRole('textbox', { name: '通知目标标识' });
  const name = page.getByRole('textbox', { name: '通知目标名称' });
  const submit = page.getByRole('button', { name: '创建通知目标', exact: true });
  await key.fill(usedKey);
  await name.fill(newName);
  await submit.click();

  await expect(key).toHaveAccessibleDescription(/这个标识已被其他通知目标使用，请换一个/);
  await expect(key).toHaveAttribute('aria-invalid', 'true');
  await expect(key).toHaveValue(usedKey);
  await expect(name).toHaveValue(newName);
  expect(await savedNames()).toEqual([{ channelKey: usedKey, channelName: `原排产群 ${suffix}` }]);

  await key.fill(`new_${suffix}`);
  await submit.click();
  await expect(page).toHaveURL(/\/owner\/notifications($|\?)/);
  expect(await savedNames()).toEqual([
    { channelKey: `new_${suffix}`, channelName: newName },
    { channelKey: usedKey, channelName: `原排产群 ${suffix}` },
  ]);
});

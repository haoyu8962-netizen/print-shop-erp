import { assertActivatedE2eDatabase } from '../../scripts/lib/e2e-environment';
import { requireReleasePrerequisite } from './release-prerequisite';
import { randomUUID } from 'node:crypto';
import { Client } from 'pg';
import { test, expect, type Locator } from '@playwright/test';
import {
  ADMIN_PASSWORD, ADMIN_USERNAME, expectNoNextErrorOverlay, login, uniqueSuffix,
} from './_helpers';
import { E2E_PASSWORD, E2E_USERS } from './global-setup';
import { smartBotIdDigest } from '../../lib/notification/smart-bot-identity';

// Configuration writes and simulated binding are restricted to a disposable DB.
// Never run these fixtures against the user's live notification routes.
function hasDisposableDatabase(): boolean {
  try { assertActivatedE2eDatabase(); return true; } catch { return false; }
}
test.beforeEach(() => {
  const isolationFailure = hasDisposableDatabase() ? null : 'Requires the validated disposable E2E database';
  requireReleasePrerequisite(isolationFailure);
  requireReleasePrerequisite(process.env.NOTIFICATION_MOCK_MODE === 'true' ? null : 'Requires explicit notification mock mode');
  test.skip(Boolean(isolationFailure), isolationFailure ?? '');
  test.skip(process.env.NOTIFICATION_MOCK_MODE !== 'true', 'Requires explicit mock mode; no real group messages');
});

async function setCheckbox(checkbox: Locator, checked: boolean) {
  // Base UI associates the wrapping label in a client layout effect. Waiting
  // for that accessible association avoids clicking an unhydrated SSR span.
  await expect(checkbox).toHaveAttribute('aria-labelledby', /.+/);
  await checkbox.setChecked(checked);
}

async function withFixtureDb<T>(fn: (db: Client) => Promise<T>): Promise<T> {
  if (!hasDisposableDatabase() || process.env.NOTIFICATION_MOCK_MODE !== 'true') throw new Error('Isolated mock fixture required');
  const db = new Client({ connectionString: process.env.DATABASE_URL });
  await db.connect();
  try { return await fn(db); } finally { await db.end(); }
}

const createdLogIds: string[] = [];

test.afterEach(async () => {
  // 页面按 UTC 读取推送时间。时间晚于现在的记录会持续占住“最近推送日志”的前几行，挤掉同库其他用例的记录。
  const ids = createdLogIds.splice(0);
  if (ids.length === 0) return;
  const later = await withFixtureDb(db => db.query(
    `SELECT id, "lastAttemptAt"::text FROM "NotificationLog"
      WHERE id = ANY($1::text[]) AND "lastAttemptAt" > now() AT TIME ZONE 'UTC'`, [ids]));
  expect(later.rows).toEqual([]);
});

test('ADMIN smart-only configuration, legacy read-only history, routes and mock test', async ({ page }) => {
  test.setTimeout(120_000);
  const suffix = uniqueSuffix().replace(/-/g, '_');
  const channelKey = `e2e_${suffix}`;
  const channelName = `智能机器人测试群 ${suffix}`;
  const legacyId = `legacy-${randomUUID()}`;
  const legacyName = `旧版历史群 ${suffix}`;
  const legacyKey = `legacy-private-${suffix}`;
  const legacyLogId = randomUUID();
  createdLogIds.push(legacyLogId);
  await withFixtureDb(async db => {
    await db.query(
      `INSERT INTO "NotificationChannel" (id, "channelKey", "channelName", transport, "webhookUrl", "isActive", "updatedAt")
       VALUES ($1, $1, $2, 'WECOM_GROUP_WEBHOOK', $3, true, NOW())`,
      [legacyId, legacyName, `https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=${legacyKey}`],
    );
    await db.query(
      `INSERT INTO "NotificationLog" (id, "eventType", "channelId", "messageContent", status, "errorMessage", "lastAttemptAt")
       VALUES ($1, '__TEST__', $2, 'historical fixture', 'SUCCESS', 'MOCK', now() AT TIME ZONE 'UTC')`, [legacyLogId, legacyId],
    );
    for (const event of ['ORDER_SUBMITTED', 'URGENT_ORDER', 'DAILY_WORKER_SALARY']) {
      await db.query(
        `INSERT INTO "NotificationRule" (id, "eventType", "channelIds", "messageTemplate", "isActive", "updatedAt")
         VALUES ($1, $2, ARRAY[]::text[], '测试通知', false, NOW())
         ON CONFLICT ("eventType") DO UPDATE SET "channelIds"=ARRAY[]::text[], "isActive"=false`, [randomUUID(), event],
      );
    }
    // Managed events keep old IDs as history, but delivery uses role settings.
    // Enabling after migration must not be blocked by this hidden old field.
    await db.query('UPDATE "NotificationRule" SET "channelIds"=$1::text[] WHERE "eventType"=\'ORDER_SUBMITTED\'', [[legacyId]]);
  });

  await login(page, { from: '/owner/notifications', username: ADMIN_USERNAME, password: ADMIN_PASSWORD });
  await expect(page.getByRole('heading', { name: '推送配置', exact: true })).toBeVisible();
  await expect(page.locator('[data-slot="notifications-mock-banner"]')).toBeVisible();
  const legacy = page.locator('[data-slot="legacy-notification-channels"]');
  await legacy.locator('summary').click();
  await expect(legacy).toContainText(legacyName);
  await expect(legacy.locator('form, input, button')).toHaveCount(0);
  await expect(legacy.getByRole('link', { name: '编辑' })).toHaveCount(0);
  expect(await page.content()).not.toContain(legacyKey);

  const legacyResponse = await page.goto(`/owner/notifications/channels/${legacyId}`);
  expect(await legacyResponse!.text()).not.toContain(legacyKey);
  await expect(page.getByRole('heading', { name: '旧版通知目标', exact: true })).toBeVisible();
  await expect(page.locator('main form')).toHaveCount(0);
  await page.getByRole('link', { name: '新建智能机器人目标', exact: true }).click();

  await page.locator('#channelKey').fill(channelKey);
  await page.locator('#channelName').fill(channelName);
  await expect(page.getByRole('textbox', { name: '通知方式' })).toHaveValue('企业微信群');
  await expect(page.locator('select[name="transport"], input[name="webhookUrl"]')).toHaveCount(0);
  await expect(page.getByRole('checkbox', { name: /^启用/ })).toBeDisabled();
  await page.getByRole('button', { name: '创建通知目标', exact: true }).click();
  await expect(page).toHaveURL(/\/owner\/notifications($|\?)/);
  const row = () => page.getByRole('region', { name: '企业微信通知目标列表' }).locator('tr', { hasText: channelName });
  await expect(row().getByRole('button', { name: '测试', exact: true })).toBeDisabled();

  const channelId = await withFixtureDb(async db => {
    const result = await db.query('SELECT id, transport, "isActive", "webhookUrl" FROM "NotificationChannel" WHERE "channelKey"=$1', [channelKey]);
    expect(result.rows[0]).toMatchObject({ transport: 'WECOM_SMART_BOT', isActive: false, webhookUrl: null });
    const id: string = result.rows[0].id;
    // Simulate an already-verified callback solely in the disposable fixture.
    // This UI spec does not claim to verify enterprise WeChat binding/network.
    const digest = smartBotIdDigest(process.env.WECOM_SMART_BOT_ID!);
    await db.query(
      `UPDATE "NotificationChannel" SET "smartBotBotDigest"=$2, "smartBotTargetId"=$3,
       "smartBotChatType"='GROUP', "smartBotBoundAt"=NOW(), "updatedAt"=NOW() WHERE id=$1`,
      [id, digest, `fake-group-${suffix}`],
    );
    return id;
  });
  await page.goto(`/owner/notifications/channels/${channelId}`);
  await expect(page.getByRole('status', { name: '已绑定企业微信群', exact: true })).toBeVisible();
  await setCheckbox(page.getByRole('checkbox', { name: /^启用/ }), true);
  await page.getByRole('button', { name: '保存修改', exact: true }).click();
  await expect(page).toHaveURL(/\/owner\/notifications($|\?)/);

  await page.goto('/owner/settings');
  const factory = page.getByRole('region', { name: '工厂确认人通知路由' });
  await expect(factory.getByRole('checkbox', { name: `工厂确认人：${legacyName}` })).toHaveCount(0);
  await factory.getByLabel('角色开关').selectOption('true');
  await setCheckbox(factory.getByRole('checkbox', { name: `工厂确认人：${channelName}` }), true);
  await page.getByRole('button', { name: '保存设置' }).click();
  await expect(page.getByRole('status')).toContainText('设置已保存');

  await page.goto('/owner/notifications/rules/ORDER_SUBMITTED');
  await expect(page.getByText('接收人：', { exact: false })).toContainText('工厂确认人');
  await expect(page.getByRole('link', { name: '管理接收群', exact: true })).toHaveAttribute('href', '/owner/settings');
  await expect(page.getByRole('checkbox', { name: channelName })).toHaveCount(0);
  await setCheckbox(page.getByRole('checkbox', { name: '启用此规则' }), true);
  await page.getByRole('button', { name: '保存修改', exact: true }).click();
  await expect(page).toHaveURL(/\/owner\/notifications($|\?)/);
  await expect(row().getByRole('button', { name: '删除', exact: true })).toBeDisabled();

  await page.goto('/owner/notifications/rules/URGENT_ORDER');
  await expect(page.getByRole('checkbox', { name: legacyName })).toHaveCount(0);
  await setCheckbox(page.getByRole('checkbox', { name: channelName }), true);
  await setCheckbox(page.getByRole('checkbox', { name: '启用此规则' }), true);
  await page.getByRole('button', { name: '保存修改', exact: true }).click();
  await expect(page).toHaveURL(/\/owner\/notifications($|\?)/);

  await row().getByRole('button', { name: '测试', exact: true }).click();
  await expect(row().getByText('测试结果已记录', { exact: true })).toBeVisible();
  await withFixtureDb(async db => {
    const result = await db.query('SELECT status, "errorMessage" FROM "NotificationLog" WHERE "channelId"=$1', [channelId]);
    expect(result.rows).toEqual([{ status: 'SUCCESS', errorMessage: 'MOCK' }]);
  });

  await page.goto('/owner/settings');
  await setCheckbox(factory.getByRole('checkbox', { name: `工厂确认人：${channelName}` }), false);
  await factory.getByLabel('角色开关').selectOption('false');
  await page.getByRole('button', { name: '保存设置' }).click();
  await expect(page.getByRole('status')).toContainText('设置已保存');
  await page.goto('/owner/notifications/rules/URGENT_ORDER');
  await setCheckbox(page.getByRole('checkbox', { name: channelName }), false);
  await setCheckbox(page.getByRole('checkbox', { name: '启用此规则' }), false);
  await page.getByRole('button', { name: '保存修改', exact: true }).click();
  await expect(page).toHaveURL(/\/owner\/notifications($|\?)/);
  await row().getByRole('button', { name: '删除', exact: true }).click();
  await page.getByRole('alertdialog').getByRole('button', { name: '永久删除', exact: true }).click();
  await expect(row().getByRole('alert', { name: '删除失败', exact: true })).toContainText('历史推送记录');
  await expectNoNextErrorOverlay(page);
});

test('管理员可以处理缺少原群信息的历史消息，并结束停止重试的消息', async ({ page }) => {
  const suffix = uniqueSuffix().replace(/-/g, '_');
  const unknownGroup = `待核对历史群 ${suffix}`;
  const stoppedGroup = `停止重试群 ${suffix}`;
  const stoppedLogId = `stopped-${randomUUID()}`;
  await withFixtureDb(async db => {
    for (const row of [
      { name: unknownGroup, logId: `unknown-${randomUUID()}`, status: 'UNKNOWN', code: 'NotificationDeliveryUnknownError' },
      { name: stoppedGroup, logId: stoppedLogId, status: 'RETRYING', code: 'NotificationReplayTerminalError' },
    ]) {
      const channelId = `channel-${randomUUID()}`;
      const deliveryKey = `notification:URGENT_ORDER:${row.logId}`;
      createdLogIds.push(row.logId);
      await db.query(
        `INSERT INTO "NotificationChannel" (id, "channelKey", "channelName", transport, "isActive", "updatedAt")
         VALUES ($1, $1, $2, 'WECOM_SMART_BOT', false, NOW())`, [channelId, row.name],
      );
      await db.query(
        `INSERT INTO "BackgroundJob" (id, type, queue, "dedupeKey", payload, status, attempts, "finishedAt", "lastErrorCode", "updatedAt")
         VALUES ($1, 'NOTIFICATION', 'LIGHT', $2, $3::jsonb, 'DEAD', 5, NOW(), $4, NOW())`,
        [`job-${randomUUID()}`, deliveryKey, JSON.stringify({ event: 'URGENT_ORDER', payload: {} }), row.code],
      );
      await db.query(
        `INSERT INTO "NotificationLog" (id, "eventType", "channelId", "messageContent", status, "deliveryKey", "deliveryStateVersion", "lastAttemptAt")
         VALUES ($1, 'URGENT_ORDER', $2, '历史消息', $3::"NotificationStatus", $4, 3, now() AT TIME ZONE 'UTC')`,
        [row.logId, channelId, row.status, deliveryKey],
      );
    }
  });

  await login(page, { from: '/owner/notifications', username: ADMIN_USERNAME, password: ADMIN_PASSWORD });
  const queue = page.getByRole('region', { name: '待人工处理的推送' });
  const unknownRow = queue.locator('tr', { hasText: unknownGroup });
  await expect(unknownRow.getByRole('button', { name: '确认未送达并重发' })).toBeDisabled();
  await expect(unknownRow).toContainText('该历史消息没有保存原群信息，只能确认已送达或忽略');

  const stoppedRow = queue.locator('tr', { hasText: stoppedGroup });
  await stoppedRow.getByRole('button', { name: '不再补发', exact: true }).click();
  const dialog = page.getByRole('alertdialog');
  const confirm = dialog.getByRole('button', { name: '确认不再补发', exact: true });
  await expect(confirm).toBeDisabled();
  await dialog.getByRole('textbox', { name: /不再补发的理由/ }).fill('已电话通知对方');
  await confirm.click();
  await expect(stoppedRow).toHaveCount(0);
  await expect(unknownRow).toHaveCount(1);
  await expect(page.getByRole('status').filter({ hasText: '已记录理由，该消息不再补发' })).toContainText(stoppedGroup);

  await withFixtureDb(async db => {
    const log = await db.query('SELECT status, "errorMessage" FROM "NotificationLog" WHERE id=$1', [stoppedLogId]);
    expect(log.rows).toEqual([{ status: 'FAILED', errorMessage: '人工关闭：已电话通知对方' }]);
    const audit = await db.query('SELECT action FROM "BusinessAuditLog" WHERE "entityId"=$1', [stoppedLogId]);
    expect(audit.rows).toEqual([{ action: 'CLOSE_UNDELIVERED_NOTIFICATION' }]);
  });
  await expectNoNextErrorOverlay(page);
});

test('逐一确认两个群未送达后，列表外显示剩余待核对数量和重新入队结果', async ({ page }) => {
  const suffix = uniqueSuffix().replace(/-/g, '_');
  const groups = [`核对甲群 ${suffix}`, `核对乙群 ${suffix}`];
  const jobId = `job-${randomUUID()}`;
  const deliveryKey = `notification:OUTSOURCE_OVERDUE:${randomUUID()}`;
  const logIds = groups.map(() => `unknown-${randomUUID()}`);
  await withFixtureDb(async db => {
    await db.query(
      `INSERT INTO "BackgroundJob" (id, type, queue, "dedupeKey", payload, status, attempts, "maxAttempts", "finishedAt", "lastErrorCode", "updatedAt")
       VALUES ($1, 'NOTIFICATION', 'LIGHT', $2, $3::jsonb, 'DEAD', 1, 4, NOW(), 'NotificationDeliveryUnknownError', NOW())`,
      [jobId, deliveryKey, JSON.stringify({ event: 'OUTSOURCE_OVERDUE', payload: { outsourceId: `outsource-${suffix}`, supplierName: '顺达烫金厂', orderNo: `GD-${suffix}`, daysOverdue: 2, expectedDate: '2026/12/01' } })],
    );
    for (const [index, name] of groups.entries()) {
      const channelId = `channel-${randomUUID()}`;
      createdLogIds.push(logIds[index]!);
      await db.query(
        `INSERT INTO "NotificationChannel" (id, "channelKey", "channelName", transport, "isActive", "updatedAt")
         VALUES ($1, $1, $2, 'WECOM_SMART_BOT', false, NOW())`, [channelId, name],
      );
      await db.query(
        `INSERT INTO "NotificationLog" (id, "eventType", "channelId", "destinationFingerprint", "messageContent", status, "deliveryKey", "deliveryStateVersion", "lastAttemptAt")
         VALUES ($1, 'OUTSOURCE_OVERDUE', $2, $3, '外协超期 顺达烫金厂', 'UNKNOWN', $4, 3, now() AT TIME ZONE 'UTC')`,
        [logIds[index], channelId, `fingerprint-${channelId}`, deliveryKey],
      );
    }
  });

  await login(page, { from: '/owner/notifications', username: ADMIN_USERNAME, password: ADMIN_PASSWORD });
  const queue = page.getByRole('region', { name: '待人工处理的推送' });
  // 结果显示在表格之外：处置后该行会换成别的操作或移出列表。
  const receipt = page.getByRole('status').filter({ hasNot: page.locator('table') });
  const confirmNotDelivered = async (group: string) => {
    const row = queue.locator('tr', { hasText: group });
    await row.getByRole('button', { name: '确认未送达并重发', exact: true }).click();
    await page.getByRole('alertdialog').getByRole('button', { name: '确认未送达并重发', exact: true }).click();
    await expect(row.getByRole('button', { name: '确认未送达并重发', exact: true })).toHaveCount(0);
  };

  await confirmNotDelivered(groups[0]!);
  await expect(receipt.filter({ hasText: '同一任务仍有 1 条待核对' })).toBeVisible();
  await expect(queue.getByRole('status')).toHaveCount(0);
  await confirmNotDelivered(groups[1]!);
  await expect(receipt.filter({ hasText: '已按原任务内容与原投递目标重新入队' })).toContainText(groups[1]!);
  await expect(receipt.filter({ hasText: '仍有 1 条待核对' })).toHaveCount(0);

  await withFixtureDb(async db => {
    const logs = await db.query('SELECT status FROM "NotificationLog" WHERE id = ANY($1::text[])', [logIds]);
    expect(logs.rows).toEqual([{ status: 'RETRYING' }, { status: 'RETRYING' }]);
    const job = await db.query('SELECT status FROM "BackgroundJob" WHERE id=$1', [jobId]);
    expect(job.rows).toEqual([{ status: 'PENDING' }]);
    // 群地址是虚构的，不留给其他用例的执行器领取。
    await db.query(`UPDATE "BackgroundJob" SET status='CANCELLED', "finishedAt"=NOW() WHERE id=$1`, [jobId]);
  });
  await expectNoNextErrorOverlay(page);
});

test('SALES cannot open owner notification configuration', async ({ page }) => {
  await login(page, { from: '/orders', username: E2E_USERS.sales.username, password: E2E_PASSWORD });
  await page.goto('/owner/notifications');
  await expect(page.getByRole('heading', { name: '推送配置', exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: '创建通知目标', exact: true })).toHaveCount(0);
});

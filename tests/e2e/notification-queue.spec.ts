import { randomUUID } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import { assertActivatedE2eDatabase } from '../../scripts/lib/e2e-environment';
import {
  ADMIN_PASSWORD, ADMIN_USERNAME, E2E_USERS, getUserIdByUsername, login, uniqueSuffix, withDb,
} from './_helpers';

type PendingLog = {
  eventType: string;
  messageContent: string;
  orderId?: string;
  /** 默认取当前时间，排在待处理列表最前。 */
  lastAttemptAt?: Date;
  /** 自动重试已停止的未送达消息；默认为回执缺失、等待核对的消息。 */
  stopped?: boolean;
};

const createdLogIds: string[] = [];

async function createGroup(name: string) {
  const id = `queue-group-${randomUUID()}`;
  await withDb((db) => db.query(
    `INSERT INTO "NotificationChannel" (id, "channelKey", "channelName", transport, "isActive", "updatedAt")
     VALUES ($1, $1, $2, 'WECOM_SMART_BOT', false, NOW())`, [id, name]));
  return id;
}

async function createPendingLogs(channelId: string, logs: readonly PendingLog[]): Promise<string[]> {
  const ids = logs.map(() => `queue-log-${randomUUID()}`);
  await withDb(async (db) => {
    for (const [index, log] of logs.entries()) {
      const id = ids[index]!;
      const deliveryKey = `notification:${log.eventType}:${id}`;
      await db.query(
        `INSERT INTO "BackgroundJob" (id, type, queue, "dedupeKey", payload, status, attempts, "finishedAt", "lastErrorCode", "updatedAt")
         VALUES ($1, 'NOTIFICATION', 'LIGHT', $2, $3::jsonb, 'DEAD', 5, NOW(), $4, NOW())`,
        [`job-${id}`, deliveryKey, JSON.stringify({ event: log.eventType, payload: {} }),
          log.stopped ? 'NotificationReplayTerminalError' : 'NotificationDeliveryUnknownError']);
      await db.query(
        `INSERT INTO "NotificationLog" (id, "eventType", "channelId", "messageContent", status, "relatedOrderId", "deliveryKey", "destinationFingerprint", "deliveryStateVersion", "lastAttemptAt")
         VALUES ($1, $2, $3, $4, $5::"NotificationStatus", $6, $7, repeat('f', 64), 3, COALESCE($8::timestamptz, now()) AT TIME ZONE 'UTC')`,
        [id, log.eventType, channelId, log.messageContent, log.stopped ? 'RETRYING' : 'UNKNOWN', log.orderId ?? null, deliveryKey, log.lastAttemptAt ?? null]);
    }
  });
  createdLogIds.push(...ids);
  return ids;
}

async function createOrder(orderNo: string) {
  const id = `queue-order-${randomUUID()}`;
  const salesId = await getUserIdByUsername(E2E_USERS.sales.username);
  await withDb((db) => db.query(
    `INSERT INTO "Order" (id, "orderNo", "submitterId", "submitterRole", "settlementType", "createdById", status, "updatedAt")
     VALUES ($1, $2, $3, 'SALES', 'EXTERNAL_SALES', $3, 'DRAFT', NOW())`, [id, orderNo, salesId]));
  return id;
}

async function logStatus(id: string): Promise<string> {
  return withDb(async (db) => (
    await db.query<{ status: string }>('SELECT status FROM "NotificationLog" WHERE id = $1', [id])).rows[0]!.status);
}

/** 待人工处理的总数，口径与页面一致：结果不明，或自动重试已经停止。 */
async function pendingCount(): Promise<number> {
  return withDb(async (db) => (await db.query<{ count: number }>(
    `SELECT count(*)::int AS count FROM "NotificationLog" log
      WHERE log.status = 'UNKNOWN' OR (log.status = 'RETRYING' AND EXISTS (
        SELECT 1 FROM "BackgroundJob" job WHERE job."dedupeKey" = log."deliveryKey" AND job.status = 'DEAD'))`)).rows[0]!.count);
}

const queue = (page: Page) => page.getByRole('region', { name: '待人工处理的推送' });
const history = (page: Page) => page.getByRole('region', { name: '最近推送日志' });

test.beforeAll(() => {
  assertActivatedE2eDatabase();
});

test.afterEach(async () => {
  // 未处理的记录会一直留在待办里，结束后标记完成，避免影响同库其他用例。
  await withDb((db) => db.query(
    `UPDATE "NotificationLog" SET status = 'SUCCESS' WHERE id = ANY($1::text[]) AND status IN ('UNKNOWN', 'RETRYING')`,
    [createdLogIds.splice(0)]));
});

test('同一分钟发到同一群的同类通知可以按工单号或内容区分，并只处理选中的一条', async ({ page }) => {
  const suffix = uniqueSuffix().toUpperCase();
  const group = `核对群 ${suffix}`;
  const channelId = await createGroup(group);
  const [firstNo, secondNo] = [`E2E-${suffix}-A`, `E2E-${suffix}-B`];
  const sentAt = new Date();
  const [first, second, , stopped] = await createPendingLogs(channelId, [
    { eventType: 'ORDER_OVERDUE', messageContent: `🚚 **交期逾期**\n工单：${firstNo}\n已逾期：2 天`, orderId: await createOrder(firstNo), lastAttemptAt: sentAt },
    // 管理员自定义的模板可以不写工单号，页面仍要能对应到工单。
    { eventType: 'ORDER_OVERDUE', messageContent: '工单已逾期，请尽快安排', orderId: await createOrder(secondNo), lastAttemptAt: sentAt },
    { eventType: 'OUTSOURCE_OVERDUE', messageContent: `⚠️ **外协超期**\n供应商：顺达烫金厂 ${suffix}\n预计回货日：2026/12/01`, lastAttemptAt: sentAt },
    { eventType: 'OUTSOURCE_OVERDUE', messageContent: `⚠️ **外协超期**\n供应商：永兴覆膜厂 ${suffix}\n预计回货日：2026/12/02`, lastAttemptAt: sentAt, stopped: true },
  ]);

  await login(page, { from: '/owner/notifications', username: ADMIN_USERNAME, password: ADMIN_PASSWORD });
  for (const list of [queue(page), history(page)]) {
    await expect(list.locator('tr', { hasText: firstNo })).toHaveCount(1);
    await expect(list.locator('tr', { hasText: secondNo })).toHaveCount(1);
    await expect(list.locator('tr', { hasText: `顺达烫金厂 ${suffix}` })).toHaveCount(1);
    await expect(list.locator('tr', { hasText: `永兴覆膜厂 ${suffix}` })).toHaveCount(1);
  }

  const dialog = page.getByRole('alertdialog');
  const secondRow = queue(page).locator('tr', { hasText: secondNo });
  for (const button of ['确认未送达并重发', '忽略', '确认已送达']) {
    await secondRow.getByRole('button', { name: button, exact: true }).click();
    await expect(dialog).toContainText(secondNo);
    await expect(dialog).toContainText('工单已逾期，请尽快安排');
    await expect(dialog).toContainText(group);
    await expect(dialog).not.toContainText(firstNo);
    if (button !== '确认已送达') await dialog.getByRole('button', { name: '取消', exact: true }).click();
  }
  await dialog.getByRole('button', { name: '确认已送达', exact: true }).click();
  await expect(secondRow).toHaveCount(0);
  expect([await logStatus(first!), await logStatus(second!)]).toEqual(['UNKNOWN', 'SUCCESS']);

  const stoppedRow = queue(page).locator('tr', { hasText: `永兴覆膜厂 ${suffix}` });
  await stoppedRow.getByRole('button', { name: '不再补发', exact: true }).click();
  await expect(dialog).toContainText(`供应商：永兴覆膜厂 ${suffix}`);
  await expect(dialog).toContainText(group);
  await dialog.getByRole('textbox', { name: /不再补发的理由/ }).fill('已电话通知外协厂');
  await dialog.getByRole('button', { name: '确认不再补发', exact: true }).click();
  await expect(stoppedRow).toHaveCount(0);
  expect(await logStatus(stopped!)).toBe('FAILED');
});

test('处理完末页最后一条后显示剩余的待处理消息，过大的页码也回到最后一页', async ({ page }) => {
  const suffix = uniqueSuffix().toUpperCase();
  const channelId = await createGroup(`分页群 ${suffix}`);
  // 补到刚好多出一条，让最早的一条单独占最后一页。
  const existing = await pendingCount();
  const fullPages = Math.max(1, Math.ceil(existing / 25));
  const oldest = `最早的外协超期 ${suffix}`;
  await createPendingLogs(channelId, [
    ...Array.from({ length: fullPages * 25 - existing }, (_, index) => ({
      eventType: 'OUTSOURCE_OVERDUE', messageContent: `外协超期 ${suffix} ${index}`,
    })),
    { eventType: 'OUTSOURCE_OVERDUE', messageContent: oldest, lastAttemptAt: new Date('2001-01-01T00:00:00Z') },
  ]);
  expect(await pendingCount()).toBe(fullPages * 25 + 1);

  await login(page, { from: `/owner/notifications?unknownPage=${fullPages + 1}`, username: ADMIN_USERNAME, password: ADMIN_PASSWORD });
  const rows = queue(page).locator('tbody tr');
  await expect(rows).toHaveCount(1);
  await expect(rows).toContainText(oldest);
  await rows.getByRole('button', { name: '确认已送达', exact: true }).click();
  await page.getByRole('alertdialog').getByRole('button', { name: '确认已送达', exact: true }).click();

  const summary = page.getByText(
    fullPages > 1 ? `共 ${fullPages * 25} 条，第 ${fullPages} / ${fullPages} 页` : `共 ${fullPages * 25} 条`,
    { exact: true },
  );
  await expect(summary).toBeVisible();
  await expect(rows).toHaveCount(25);
  await expect(page.getByText('没有待人工处理的消息')).toHaveCount(0);
  expect(await pendingCount()).toBe(fullPages * 25);

  await page.goto('/owner/notifications?unknownPage=999');
  await expect(summary).toBeVisible();
  await expect(rows).toHaveCount(25);
});

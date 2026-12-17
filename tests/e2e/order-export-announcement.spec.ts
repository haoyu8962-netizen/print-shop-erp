import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { E2E_PASSWORD, E2E_USERS, getUserIdByUsername, login, withDb } from './_helpers';

type ExportStatus = 'PENDING' | 'READY' | 'FAILED' | 'EXPIRED';

test('后台导出结束时，读屏提示按各份文件分别说明已生成、失败或过期', async ({ page }) => {
  test.setTimeout(120_000);
  const owner = E2E_USERS.owner!.username;
  const ownerId = await getUserIdByUsername(owner);
  const run = randomUUID();
  const addExport = (name: string, status: ExportStatus) => withDb((db) => db.query(
    `INSERT INTO "OrderExport" (id, "requestKey", "createdById", filters, "snapshotAt", "schemaVersion", status, "fileName", "matchedOrderCount", "expiresAt", "createdAt", "updatedAt")
     VALUES ($1, $2, $3, '{"scope":"all"}', now() AT TIME ZONE 'UTC', 3, $4::"OrderExportStatus", $5, 1, (now() AT TIME ZONE 'UTC') + interval '1 day', clock_timestamp() AT TIME ZONE 'UTC', now() AT TIME ZONE 'UTC')`,
    [`${run}-${name}`, randomUUID(), ownerId, status, `${name}.xlsx`]));
  const finish = (name: string, status: ExportStatus) => withDb((db) => db.query(
    'UPDATE "OrderExport" SET status = $2::"OrderExportStatus" WHERE id = $1', [`${run}-${name}`, status]));

  try {
    await addExport('旧文件', 'READY');
    for (const name of ['第一份', '第二份', '第三份', '第四份']) await addExport(name, 'PENDING');
    await login(page, { from: '/orders?queue=all', username: owner, password: E2E_PASSWORD });
    await expect(page.getByRole('button', { name: /导出工单.*生成中/ })).toBeVisible();
    // 提示区在页面中一直存在，内容为空时也能定位。
    const announcement = page.locator('p[role="status"][aria-live="polite"].sr-only').filter({ hasText: /导出/ });
    await expect(announcement).toHaveCount(0);

    // 还有其他文件在生成时，先结束的一份也要说明。
    await finish('第一份', 'FAILED');
    await expect(announcement).toHaveText('导出“第一份.xlsx”失败，请重新导出。', { timeout: 20_000 });
    await finish('第二份', 'READY');
    await expect(announcement).toHaveText('导出“第二份.xlsx”已生成，可以下载。', { timeout: 20_000 });
    await finish('第三份', 'EXPIRED');
    await expect(announcement).toHaveText('导出“第三份.xlsx”已过期，请重新导出。', { timeout: 20_000 });
    // 最后一份失败时，列表里仍有可下载的旧文件。
    await finish('第四份', 'FAILED');
    await expect(announcement).toHaveText('导出“第四份.xlsx”失败，请重新导出。', { timeout: 20_000 });

    await page.getByRole('button', { name: '导出工单', exact: true }).click();
    const rows = page.getByRole('list', { name: '最近导出记录' }).getByRole('listitem');
    await expect(rows.filter({ hasText: '第四份.xlsx' })).toContainText('生成失败，请重新导出');
    await expect(rows.filter({ hasText: '旧文件.xlsx' }).getByRole('button', { name: '下载', exact: true })).toBeVisible();
  } finally {
    await withDb((db) => db.query('DELETE FROM "OrderExport" WHERE id LIKE $1', [`${run}-%`]));
  }
});

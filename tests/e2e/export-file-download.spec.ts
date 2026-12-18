import { randomUUID } from 'node:crypto';
import { chmod, mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { agentMonthlyBillExportArtifactPath } from '../../lib/agent-monthly-billing/export-artifact';
import { orderExportArtifactPath } from '../../lib/order/export-artifact';
import { E2E_PASSWORD, E2E_USERS, getUserIdByUsername, login, withDb } from './_helpers';

const FILE_BYTES = Buffer.from('e2e-export-file-content');

const EXPORTS = {
  工单导出: {
    table: 'OrderExport', auditAction: 'ORDER_EXPORT_DOWNLOADED', page: '/orders?queue=all', list: '最近导出记录',
    href: (id: string) => `/api/orders/exports/${id}`, filePath: orderExportArtifactPath,
    open: (page: Page) => page.getByRole('button', { name: '导出工单', exact: true }).click(),
  },
  月账导出: {
    table: 'AgentMonthlyBillExport', auditAction: 'AGENT_MONTHLY_BILL_EXPORT_DOWNLOADED', page: '/owner/agent-bills', list: '月账单最近导出',
    href: (id: string) => `/api/owner/agent-bills/exports/${id}`, filePath: agentMonthlyBillExportArtifactPath,
    open: async () => undefined,
  },
};

for (const [name, kind] of Object.entries(EXPORTS)) {
  test.describe(name, () => {
    let id: string;
    let file: string;

    test.beforeEach(async ({ page }) => {
      id = randomUUID();
      file = kind.filePath(`${id}.xlsx`);
      await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
      await writeFile(file, FILE_BYTES, { mode: 0o600 });
      const ownerId = await getUserIdByUsername(E2E_USERS.owner!.username);
      // 两张表的时间列类型不同，统一按 UTC 写入。
      await withDb(async (db) => {
        await db.query(`SET TIME ZONE 'UTC'`);
        await db.query(
          `INSERT INTO "${kind.table}" (id, "requestKey", "createdById", filters, "snapshotAt", status, "artifactName", "fileName", "byteSize", "completedAt", "expiresAt", "createdAt", "updatedAt")
           VALUES ($1, $2, $3, '{"scope":"all"}', now(), 'READY', $4, $5, $6, now(), now() + interval '1 hour', clock_timestamp(), now())`,
          [id, randomUUID(), ownerId, `${id}.xlsx`, `下载核对-${id}.xlsx`, FILE_BYTES.length],
        );
      });
      await login(page, { from: kind.page, username: E2E_USERS.owner!.username, password: E2E_PASSWORD });
    });

    test.afterEach(async () => {
      await rm(file, { force: true });
      await withDb((db) => db.query(`DELETE FROM "${kind.table}" WHERE id = $1`, [id]));
    });

    const saved = () => withDb(async (db) => (await db.query<{ status: string; downloads: number; audits: number }>(
      `SELECT status::text, "downloadCount" AS downloads,
              (SELECT count(*)::int FROM "BusinessAuditLog" WHERE action = $2 AND "entityId" = $1) AS audits
         FROM "${kind.table}" WHERE id = $1`, [id, kind.auditAction])).rows[0]);

    async function exportRow(page: Page) {
      await kind.open(page);
      const row = page.getByRole('list', { name: kind.list }).getByRole('listitem').filter({ hasText: id });
      return { row, button: row.getByRole('button', { name: '下载', exact: true }) };
    }

    test('文件暂时无法打开时保留下载入口，恢复后用原按钮下载成功', async ({ page }) => {
      const { row, button } = await exportRow(page);
      await chmod(file, 0o000);
      await button.click();
      await expect(row.getByRole('alert')).toHaveText('暂时无法下载，请稍后重试。');
      expect(await saved()).toEqual({ status: 'READY', downloads: 0, audits: 0 });
      const unavailable = await page.request.get(kind.href(id));
      expect(unavailable.status()).toBe(503);
      expect(unavailable.headers()['retry-after']).toBe('5');
      expect(await unavailable.json()).toEqual({ error: '导出文件暂时无法读取，请稍后重试' });

      await chmod(file, 0o600);
      const downloaded = page.waitForEvent('download');
      await button.click();
      expect((await downloaded).suggestedFilename()).toBe(`下载核对-${id}.xlsx`);
      await expect(row.getByRole('alert')).toHaveCount(0);
      expect(await saved()).toEqual({ status: 'READY', downloads: 1, audits: 1 });
    });

    test('只查询文件信息不计下载，正式下载只计一次', async ({ page, request }) => {
      for (let round = 0; round < 2; round += 1) {
        const info = await page.request.head(kind.href(id));
        expect(info.status()).toBe(200);
        expect(info.headers()['content-type']).toContain('spreadsheetml');
        expect(info.headers()['content-disposition']).toContain(encodeURIComponent(`下载核对-${id}.xlsx`));
        expect(await info.body()).toHaveLength(0);
      }
      expect(await saved()).toEqual({ status: 'READY', downloads: 0, audits: 0 });

      const file = await page.request.get(kind.href(id));
      expect(file.status()).toBe(200);
      expect(await file.body()).toEqual(FILE_BYTES);
      expect(await saved()).toEqual({ status: 'READY', downloads: 1, audits: 1 });

      // 查询信息同样核对登录、归属和有效期。
      expect((await request.head(kind.href(id))).status()).toBe(401);
      expect((await page.request.head(kind.href(randomUUID()))).status()).toBe(404);
      const otherAdminId = await getUserIdByUsername(E2E_USERS.foreman!.username);
      await withDb((db) => db.query(`UPDATE "${kind.table}" SET "createdById" = $2 WHERE id = $1`, [id, otherAdminId]));
      expect((await page.request.head(kind.href(id))).status()).toBe(404);
    });

    test('文件已经丢失时提示重新生成，并把记录改为失败', async ({ page }) => {
      const { row, button } = await exportRow(page);
      await rm(file);
      await button.click();
      await expect(row.getByRole('alert')).toHaveText('导出文件不存在或已过期，请重新生成。');
      expect(await saved()).toEqual({ status: 'FAILED', downloads: 0, audits: 0 });
      expect((await page.request.get(kind.href(id))).status()).toBe(410);
    });
  });
}

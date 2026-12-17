import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { expect, test, type Page } from '@playwright/test';
import { agentMonthlyBillExportArtifactPath } from '../../lib/agent-monthly-billing/export-artifact';
import { E2E_PASSWORD, E2E_USERS, getUserIdByUsername, login, withDb } from './_helpers';

const KINDS = {
  ORDER_EXPORT: { table: 'OrderExport', linkName: '请在工单列表重新导出', pathname: '/orders' },
  AGENT_MONTHLY_BILL_EXPORT: {
    table: 'AgentMonthlyBillExport', linkName: '请在外部销售月账单重新导出', pathname: '/owner/agent-bills',
  },
} as const;

type Kind = keyof typeof KINDS;

test.describe('失败导出的重新导出入口', () => {
  let ownerId: string;
  let jobs: Record<Kind, { id: string; exportId: string; code: string }>;

  test.beforeEach(async () => {
    ownerId = await getUserIdByUsername(E2E_USERS.owner!.username);
    const job = () => ({ id: randomUUID(), exportId: randomUUID(), code: `E2E-${randomUUID()}` });
    jobs = { ORDER_EXPORT: job(), AGENT_MONTHLY_BILL_EXPORT: job() };
    await withDb(async (db) => {
      await db.query(`SET TIME ZONE 'UTC'`);
      for (const [type, { table }] of Object.entries(KINDS)) {
        const { id, exportId, code } = jobs[type as Kind];
        await db.query(
          `INSERT INTO "BackgroundJob" (id, type, queue, "dedupeKey", payload, status, attempts, "maxAttempts", "finishedAt", "lastErrorCode", "createdAt", "updatedAt")
           VALUES ($1, $2, 'HEAVY', $3, $4, 'DEAD', 3, 3, now(), $5, clock_timestamp(), now())`,
          [id, type, `e2e-export-entry:${id}`, JSON.stringify({ exportId }), code],
        );
        await db.query(
          `INSERT INTO "${table}" (id, "requestKey", "createdById", filters, "snapshotAt", status, "fileName", "backgroundJobId", "lastErrorCode", "expiresAt", "createdAt", "updatedAt")
           VALUES ($1, $2, $3, '{}', now(), 'FAILED', $4, $5, $6, now() + interval '1 hour', clock_timestamp(), now())`,
          [exportId, randomUUID(), ownerId, `入口核对-${exportId}.xlsx`, id, code],
        );
      }
    });
  });

  test.afterEach(async () => {
    await withDb(async (db) => {
      for (const [type, { table }] of Object.entries(KINDS)) {
        await db.query(`DELETE FROM "${table}" WHERE id = $1`, [jobs[type as Kind].exportId]);
        await db.query(`DELETE FROM "BackgroundJob" WHERE id = $1`, [jobs[type as Kind].id]);
      }
    });
  });

  async function openEntry(page: Page, kind: Kind) {
    await login(page, {
      from: '/owner/background-jobs?status=failed', username: E2E_USERS.owner!.username, password: E2E_PASSWORD,
    });
    const link = page.getByRole('row').filter({ hasText: jobs[kind].code }).getByRole('link');
    await expect(link).toHaveText('重新导出');
    await link.click();
    await page.waitForURL((url) => url.pathname !== '/owner/background-jobs');
    expect(new URL(page.url()).pathname).toBe(KINDS[kind].pathname);
  }

  test('月账单导出失败后进入月账单页，并能重新导出成功', async ({ page }) => {
    await openEntry(page, 'AGENT_MONTHLY_BILL_EXPORT');
    const { exportId } = jobs.AGENT_MONTHLY_BILL_EXPORT;
    await expect(page.getByRole('list', { name: '月账单最近导出' }).getByRole('listitem').filter({ hasText: exportId }))
      .toContainText('失败');

    const created = () => withDb(async (db) => (await db.query<{ status: string; artifactName: string | null }>(
      `SELECT status::text, "artifactName" FROM "AgentMonthlyBillExport"
        WHERE "createdById" = $1 AND "createdAt" > (SELECT "createdAt" FROM "AgentMonthlyBillExport" WHERE id = $2)`,
      [ownerId, exportId])).rows);
    try {
      await page.getByRole('button', { name: /^导出当前结果/ }).click();
      await expect.poll(async () => (await created()).map((row) => row.status), { timeout: 30_000 }).toEqual(['READY']);
    } finally {
      // 导出的账单明细不允许删除，记录保留，只清理文件。
      for (const row of await created()) {
        if (row.artifactName) await rm(agentMonthlyBillExportArtifactPath(row.artifactName), { force: true });
      }
    }
  });

  test('工单导出失败后仍进入工单列表，能打开导出工单', async ({ page }) => {
    await openEntry(page, 'ORDER_EXPORT');
    await page.getByRole('button', { name: '导出工单', exact: true }).click();
    await expect(page.getByRole('list', { name: '最近导出记录' }).getByRole('listitem')
      .filter({ hasText: jobs.ORDER_EXPORT.exportId })).toContainText('生成失败');
  });

  test('两种失败导出的读屏说明各自写明去处', async ({ page }) => {
    await login(page, {
      from: '/owner/background-jobs?status=failed', username: E2E_USERS.owner!.username, password: E2E_PASSWORD,
    });
    for (const [type, { linkName, pathname }] of Object.entries(KINDS)) {
      const link = page.getByRole('row').filter({ hasText: jobs[type as Kind].code }).getByRole('link');
      await expect(link).toHaveAccessibleName(linkName);
      await expect(link).toHaveAttribute('href', pathname);
    }
  });
});

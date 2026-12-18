import { expect, test } from '@playwright/test';
import { E2E_PASSWORD, E2E_USERS, login, withDb } from './_helpers';

const confirmedBillCount = () => withDb(async (db) => (await db.query<{ count: number }>(
  `SELECT count(*)::int AS count FROM "AgentMonthlyBill" WHERE status = 'CONFIRMED'`,
)).rows[0]!.count);

test('待收账款求和中断时，工单看板的待收款卡提示无法读取而不是显示零', async ({ page }) => {
  test.setTimeout(120_000);
  await login(page, { from: '/orders', username: E2E_USERS.owner!.username, password: E2E_PASSWORD });
  const board = page.getByRole('region', { name: '工单决定看板' });
  const card = board.locator('a[href="/owner/agent-bills?status=CONFIRMED"]');
  await expect(card).toContainText('待收款 ·');

  // 锁住月账单表，等待收款求和语句排队后只取消这一条，其余读取在解锁后照常完成。
  let navigation: Promise<unknown> = Promise.resolve();
  await withDb(async (locker) => {
    await locker.query('BEGIN');
    await locker.query('LOCK TABLE "AgentMonthlyBill" IN ACCESS EXCLUSIVE MODE');
    try {
      navigation = page.reload();
      await expect.poll(() => withDb(async (db) => (await db.query<{ cancelled: number }>(
        `SELECT count(*) FILTER (WHERE pg_cancel_backend(pid))::int AS cancelled
           FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock'
            AND query ILIKE '%SUM(%' AND query ILIKE '%"AgentMonthlyBill"%'`,
      )).rows[0]!.cancelled), { timeout: 60_000 }).toBe(1);
    } finally {
      await locker.query('ROLLBACK');
    }
  });
  await navigation;

  await expect(page.getByText('账单统计暂时无法加载')).toBeVisible();
  await expect(card).toContainText('暂时无法读取');
  await expect(card).not.toContainText('¥');
  await expect(card).not.toContainText(/待收款 · \d+ 张/);
  // 列表仍可用，账单入口保留。
  await expect(page.getByRole('region', { name: '当前筛选合计' })).toBeVisible();
  await expect(card).toHaveAttribute('href', '/owner/agent-bills?status=CONFIRMED');

  await page.reload();
  await expect(page.getByText('账单统计暂时无法加载')).toHaveCount(0);
  await expect(card).toContainText(`待收款 · ${(await confirmedBillCount()).toLocaleString('zh-CN')} 张`);
  await expect(card).toContainText('¥');
});

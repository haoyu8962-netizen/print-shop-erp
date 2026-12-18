import AxeBuilder from '@axe-core/playwright';
import { expect, test } from '@playwright/test';
import { expectViewportGate } from '../visual/ui-gates';
import { selectBillTheme } from './_bill-ui';
import { E2E_PASSWORD, E2E_USERS, login, midPreviousShanghaiMonth, seedSettledExternalSalesOrder, uniqueSuffix, withDb } from './_helpers';

test('历史账单的期初已收注明时间未知，普通收款仍显示实际时间', async ({ page }) => {
  test.setTimeout(90_000);
  const sales = await seedSettledExternalSalesOrder({ customerRef: `archive-${uniqueSuffix()}`, settledFee: '1.00', settledAt: midPreviousShanghaiMonth() });
  const billId = `e2e-legacy-bill-${uniqueSuffix()}`;
  await login(page, { from: '/owner/bills/archive', username: E2E_USERS.owner.username, password: E2E_PASSWORD });
  try {
    // 与迁移 20260802100000、20260802113000 写入的期初记录相同：时间取自发单时间，只作排序占位。
    await withDb(async (db) => {
      await db.query(
        `INSERT INTO "Bill" (id,"salesUserId",period,"totalAmount","paidAmount",status,"issuedAt","updatedAt")
         VALUES ($1,$2,'2026-04',100,80,'PARTIAL_PAID','2026-05-02T04:30:00','2026-05-04T04:30:00')`,
        [billId, sales.agentUserId],
      );
      await db.query(
        `INSERT INTO "BillPayment" (id,"idempotencyKey","billId",amount,"paidAt","paymentMethod",remark,"recordedById")
         SELECT payment.id, payment.key, $1, payment.amount, payment.at, payment.method, payment.remark, admin.id
           FROM "User" admin, (VALUES
             ($1 || '-early', $1 || '-early', 10, TIMESTAMP '2026-05-01 04:30:00', '现金', NULL),
             ('legacy:bill-payment:' || $1, 'migration:20260802:bill-payment:' || $1, 50, TIMESTAMP '2026-05-02 04:30:00', '历史期初', '付款流水启用前的累计已收金额；具体收款时间未知'),
             ($1 || '-late', $1 || '-late', 20, TIMESTAMP '2026-05-04 04:30:00', NULL, NULL)
           ) AS payment(id, key, amount, at, method, remark)
          WHERE admin.username=$2`,
        [billId, E2E_USERS.owner.username],
      );
    });

    await page.goto(`/owner/bills/archive/${billId}`);
    const records = page.locator('section').filter({ has: page.getByRole('heading', { name: '历史收款记录', exact: true }) }).getByRole('listitem');
    await expect(records).toHaveText([
      '历史期初 · 时间未知¥ 50.00',
      '2026/05/01 12:30 · 现金¥ 10.00',
      '2026/05/04 12:30 · 未记录方式¥ 20.00',
    ]);
    for (const width of [320, 375, 768, 1280]) {
      await page.setViewportSize({ width, height: 900 });
      for (const theme of ['light', 'dark'] as const) {
        await selectBillTheme(page, theme);
        const info = test.info();
        await expectViewportGate(page, {
          ...info, project: { ...info.project, use: { ...info.project.use, viewport: { width, height: 900 } } },
        });
        expect((await new AxeBuilder({ page }).include('#admin-main').analyze()).violations).toEqual([]);
      }
    }
  } finally {
    await withDb(async (db) => {
      await db.query('DELETE FROM "BillPayment" WHERE "billId"=$1', [billId]);
      await db.query('DELETE FROM "Bill" WHERE id=$1', [billId]);
    });
  }
});

import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { E2E_PASSWORD, login, withDb } from './_helpers';

const date = '2026-11-19';

async function attendedWorker(name: string) {
  const id = `cron-daily-${randomUUID()}`;
  await withDb(async db => {
    await db.query(`INSERT INTO "User" (id, username, password, "displayName", role, "workerType", "machineType", "employmentType", "updatedAt") SELECT $1::text, $1::text::citext, password, $2, 'WORKER', 'MACHINE', 'HAND_PRESS', 'FULL_TIME', now() FROM "User" WHERE username='e2e-worker-hand'`, [id, name]);
    await db.query(`INSERT INTO "Attendance" (id,"workerId",date,"normalHours","workUnits","roleSnapshot","workerTypeSnapshot","identitySnapshotVerified","createdById","updatedAt") SELECT $1,$2,$3::date,4,0.5,'WORKER','MACHINE',true,id,now() FROM "User" WHERE username='e2e-owner'`, [randomUUID(), id, date]);
  });
  return id;
}

async function readSettlements(workerId: string) {
  return withDb(async db => (await db.query(
    `SELECT s.status::text, s."payableAmount"::text AS payable, a."actorId" AS "actorId", a."actorUsername" AS username, a."actorDisplayName" AS "displayName", a."requestMetadata" AS metadata
       FROM "PieceworkSettlement" s LEFT JOIN "BusinessAuditLog" a ON a."entityType"='PieceworkSettlement' AND a."entityId"=s.id
      WHERE s."reporterId"=$1 AND s."workDate"=$2::date`, [workerId, date])).rows);
}

test('定时日结与管理员手工锁定各自保留来源，每人每天只结算一次', async ({ page, request }) => {
  const manualId = await attendedWorker('手工锁定师傅');
  const scheduledId = await attendedWorker('定时锁定师傅');

  await login(page, { username: 'e2e-owner', password: E2E_PASSWORD, from: `/owner/salary/piecework?date=${date}` });
  const candidate = page.locator('tr').filter({ hasText: manualId });
  await candidate.getByRole('button', { name: '锁定结算', exact: true }).click();
  await page.getByRole('alertdialog').getByRole('button', { name: '锁定结算', exact: true }).click();
  await expect(page.getByText('计件结算已锁定', { exact: true })).toBeVisible();

  for (let run = 0; run < 2; run += 1) {
    const response = await request.post('/api/cron/daily-salary', {
      headers: { authorization: `Bearer ${process.env.CRON_SECRET}` }, data: { date },
    });
    expect(response.status()).toBe(200);
    expect(await response.json()).toMatchObject({ status: 'ok', date, errorCount: 0 });
  }

  const ownerId = await withDb(async db => (await db.query(`SELECT id FROM "User" WHERE username='e2e-owner'`)).rows[0].id as string);
  expect(await readSettlements(manualId)).toEqual([{ status: 'LOCKED', payable: '100.00', actorId: ownerId, username: 'e2e-owner', displayName: expect.any(String), metadata: { source: 'piecework-settlement' } }]);
  expect(await readSettlements(scheduledId)).toEqual([{ status: 'LOCKED', payable: '100.00', actorId: null, username: null, displayName: '系统日结', metadata: { source: 'piecework-settlement', trigger: 'CRON_DAILY_SALARY' } }]);

  await page.goto(`/owner/salary/piecework?date=${date}`);
  const settled = page.locator('tr').filter({ hasText: scheduledId });
  await expect(settled).toContainText('已锁定');
  await expect(settled).toContainText('100.00');
  await expect(settled.getByRole('button', { name: '锁定结算', exact: true })).toHaveCount(0);
});

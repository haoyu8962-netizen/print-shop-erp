import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { expect, test } from '@playwright/test';
import { agentMonthlyBillExportArtifactPath } from '../../lib/agent-monthly-billing/export-artifact';
import { E2E_PASSWORD, E2E_USERS, getUserIdByUsername, login, withDb } from './_helpers';

// 只用这一个账期，不与其他用例共用。
const PERIOD = '2017-04';

// 脚本未就绪时导出表单按原生方式提交；响应丢失后浏览器重新发送同一份表单，请求标识不变。
test('按账期导出生成后响应丢失，浏览器重发同一表单取回同一份导出', async ({ browser, page }) => {
  const ownerId = await getUserIdByUsername(E2E_USERS.owner!.username);
  const salesId = await getUserIdByUsername(E2E_USERS.billingSales!.username);
  await withDb((db) => db.query(
    `INSERT INTO "AgentMonthlyBill" (id, "agentUserId", period, "agentUsernameSnapshot", "agentDisplayNameSnapshot", "memberSubtotal", "totalAmount", "createdAt", "updatedAt")
     VALUES ($1, $2, $3, $4, $5, 10, 10, now() AT TIME ZONE 'UTC', now() AT TIME ZONE 'UTC')
     ON CONFLICT ("agentUserId", period) DO NOTHING`,
    [randomUUID(), salesId, PERIOD, E2E_USERS.billingSales!.username, E2E_USERS.billingSales!.displayName],
  ));
  const startedAt = await withDb(async (db) => (await db.query<{ now: Date }>('SELECT clock_timestamp() AS now')).rows[0]!.now);
  const exportsSinceStart = () => withDb(async (db) => (await db.query<{ id: string; status: string; filters: unknown; artifactName: string | null }>(
    `SELECT id, status::text, filters, "artifactName" FROM "AgentMonthlyBillExport"
      WHERE "createdById" = $1 AND "createdAt" >= $2 ORDER BY "createdAt"`,
    [ownerId, startedAt],
  )).rows);

  await login(page, { from: `/owner/agent-bills?period=${PERIOD}`, username: E2E_USERS.owner!.username, password: E2E_PASSWORD });
  const context = await browser.newContext({ javaScriptEnabled: false, storageState: await page.context().storageState() });
  const noJs = await context.newPage();
  await noJs.goto(`/owner/agent-bills?period=${PERIOD}`);
  const submit = noJs.getByRole('button', { name: /^导出当前结果/ });
  await expect(submit).toBeEnabled();

  // 第一次提交让服务器处理完，但不把响应交给浏览器，模拟网络中断。
  const submissions: string[] = [];
  await noJs.route(/\/owner\/agent-bills/, async (route) => {
    const request = route.request();
    if (request.method() !== 'POST') return route.continue();
    const body = request.postData() ?? '';
    submissions.push(/name="requestKey"\r\n\r\n([0-9a-f-]{36})/.exec(body)?.[1] ?? body);
    if (submissions.length === 1) {
      await route.fetch();
      await route.abort('connectionreset');
      return;
    }
    await route.continue();
  });
  // 数据库先完成导出，浏览器随后才载入连接中断页。等新页面就绪再重发原表单。
  await Promise.all([noJs.waitForEvent('load'), submit.click()]);
  await expect.poll(async () => (await exportsSinceStart()).map((row) => row.status)).toEqual(['READY']);
  const [first] = await exportsSinceStart();
  // 生成完成后筛选原值已擦除。
  expect(first!.filters).toEqual({});

  await noJs.reload();
  expect(submissions).toHaveLength(2);
  expect(submissions[1]).toBe(submissions[0]);
  await expect(noJs.getByText('同一请求标识不能更换筛选条件')).toHaveCount(0);
  await expect(noJs.getByText('导出已生成。')).toBeVisible();
  const rows = await exportsSinceStart();
  expect(rows.map((row) => row.id)).toEqual([first!.id]);

  await context.close();
  if (first!.artifactName) await rm(agentMonthlyBillExportArtifactPath(first!.artifactName), { force: true });
});

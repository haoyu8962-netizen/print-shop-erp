import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { saveSampleDraftFromPage } from './_order-draft';
import { E2E_PASSWORD, E2E_USERS, login, withDb } from './_helpers';

const facts = (id: string) => withDb(async db => (await db.query<{ status: string; due: string | null; total: string; completed: boolean; completedLogs: number }>(
  `SELECT status::text, to_char("promisedDate",'YYYY-MM-DD') AS due, "totalAmount"::text AS total, "completedAt" IS NOT NULL AS completed,
    (SELECT count(*)::int FROM "OrderLog" WHERE "orderId"=$1 AND action='PRODUCTION_COMPLETED') AS "completedLogs" FROM "Order" WHERE id=$1`, [id])).rows[0]!);

test('寄样申请改交期后暂停，仍可批准并恢复发货，不产生完工记录', async ({ page, browser }) => {
  test.setTimeout(180_000);
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await login(page, { username: E2E_USERS.sales.username, password: E2E_PASSWORD, from: '/orders/new' });
  const id = await saveSampleDraftFromPage(page, '寄样品', `寄样交期 ${randomUUID().slice(0, 8)}`);
  await page.getByRole('button', { name: '提交工单', exact: true }).click();
  await page.getByRole('button', { name: '确认最新报价并提交', exact: true }).click();
  await expect.poll(async () => (await facts(id)).status, { timeout: 30_000 }).toBe('PACKING');
  const before = await facts(id);
  expect(before).toMatchObject({ due: null, completed: false, completedLogs: 0 });

  // 只改变锚点不会重新打开页面，提交后的刷新可能清空刚填写的申请。
  await page.reload();
  const section = page.locator('#change-request');
  await section.getByLabel(/^修改类别/).selectOption('DUE_DATE');
  await section.getByLabel(/^新的承诺交期/).fill('2027-02-02');
  await section.getByLabel('修改原因', { exact: true }).fill('客户推迟收样');
  await section.getByRole('button', { name: /^提交修改申请/ }).click();
  await expect(page.getByRole('button', { name: '撤回申请', exact: true })).toBeVisible();

  const context = await browser.newContext({ baseURL: test.info().project.use.baseURL });
  try {
    const admin = await context.newPage();
    admin.on('pageerror', error => errors.push(error.message));
    await login(admin, { username: E2E_USERS.owner.username, password: E2E_PASSWORD, from: `/orders/${id}` });
    const panel = admin.getByRole('region', { name: '待你处理' });
    await panel.getByRole('button', { name: /^暂停/ }).click();
    await panel.getByRole('textbox', { name: '裁决说明' }).fill('等客户确认日期');
    await panel.getByRole('button', { name: '确认暂停工单', exact: true }).click();
    await admin.getByRole('alertdialog').getByRole('button', { name: '确认暂停工单', exact: true }).click();
    await expect.poll(async () => (await facts(id)).status).toBe('ON_HOLD');

    await admin.goto(`/orders/${id}`);
    await admin.getByRole('button', { name: '批准变更', exact: true }).click();
    await expect(admin.getByRole('alertdialog')).toContainText('2027/02/02');
    await admin.getByRole('alertdialog').getByRole('button', { name: '批准', exact: true }).click();
    await expect.poll(() => facts(id)).toEqual({ ...before, status: 'ON_HOLD', due: '2027-02-02' });

    await admin.goto(`/orders/${id}`);
    await panel.getByRole('button', { name: '恢复生产', exact: true }).click();
    await panel.getByRole('textbox', { name: '裁决说明' }).fill('客户已确认日期');
    await panel.getByRole('button', { name: '确认恢复生产', exact: true }).click();
    await admin.getByRole('alertdialog').getByRole('button', { name: '确认恢复生产', exact: true }).click();
    await expect.poll(() => facts(id)).toEqual({ ...before, due: '2027-02-02' });

    await admin.goto(`/orders/${id}`);
    const shipment = admin.locator('#detail-delivery-records li').filter({ has: admin.getByRole('textbox', { name: '运单号', exact: true }) }).first();
    await shipment.getByRole('textbox', { name: '运单号', exact: true }).fill(`YT${randomUUID().slice(0, 12)}`);
    await shipment.getByRole('button', { name: '确认该地址已发货', exact: true }).click();
    await admin.getByRole('alertdialog').getByRole('button', { name: '确认发货', exact: true }).click();
    await expect.poll(async () => (await facts(id)).status).toMatch(/^(SHIPPED|SETTLED)$/);
    expect(await facts(id)).toMatchObject({ completed: false, completedLogs: 0, total: before.total });
  } finally { await context.close(); }
  expect(errors).toEqual([]);
});

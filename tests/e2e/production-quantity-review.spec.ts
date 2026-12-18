import { expect, test, type Browser, type Page } from '@playwright/test';
import { seedProductionDispatchFixture } from '../visual/production-dispatch-fixture';
import { E2E_PASSWORD, E2E_USERS, login, withDb } from './_helpers';

type JobFacts = {
  status: string; completedQty: number | null; requestedQty: number | null; orderStatus: string;
  /** 每笔提成的计薪数量与同额明细数；同库其他用例会发布新工价，金额由 PostgreSQL 套件按固定工价核对。 */
  wages: { quantity: string; entries: number }[]; actions: string[];
};

async function jobFacts(orderId: string): Promise<JobFacts> {
  return withDb(async db => {
    const job = (await db.query<{ id: string; status: string; completedQty: string | null; requestedQty: string | null; orderStatus: string }>(
      `SELECT job.id, job.status, job."completedQty"::text, job."requestedQty"::text, target.status AS "orderStatus"
         FROM "ProductionJob" job JOIN "Order" target ON target.id = job."orderId" WHERE job."orderId" = $1`, [orderId])).rows[0]!;
    const wages = await db.query<{ quantity: string; entries: number }>(
      `SELECT wage.snapshot->>'completedQty' AS quantity,
          (SELECT count(*)::integer FROM "ProductionWageEntry" entry WHERE entry."wageId" = wage.id AND entry.amount = wage.amount AND entry.amount > 0) AS entries
         FROM "ProductionWage" wage WHERE wage."jobId" = $1`, [job.id]);
    const logs = await db.query<{ action: string }>(
      `SELECT action FROM "OrderLog" WHERE "orderId" = $1 AND action IN ('PRODUCTION_QUANTITY_REJECTED', 'PRODUCTION_REGISTERED') ORDER BY "createdAt"`, [orderId]);
    return { status: job.status, completedQty: job.completedQty === null ? null : Number(job.completedQty), requestedQty: job.requestedQty === null ? null : Number(job.requestedQty), orderStatus: job.orderStatus,
      wages: wages.rows, actions: logs.rows.map(row => row.action) };
  });
}

/** 经真实页面派工，再由师傅申报 999 个。 */
async function requestQuantity(page: Page, browser: Browser): Promise<string> {
  const fixture = await seedProductionDispatchFixture();
  await page.goto(`/orders/production?ids=${fixture.id}`);
  await page.getByRole('combobox', { name: '局部烫金 · 1000 个' }).selectOption(fixture.workerId);
  await page.getByRole('button', { name: '核对排单' }).click();
  await page.getByRole('button', { name: '发布排单', exact: true }).click();
  await expect(page.getByRole('status')).toContainText('已安排 1 张工单');
  const job = await withDb(async db => (await db.query<{ id: string }>('SELECT id FROM "ProductionJob" WHERE "orderId" = $1', [fixture.id])).rows[0]!);
  const context = await browser.newContext({ baseURL: test.info().project.use.baseURL });
  try {
    const worker = await context.newPage();
    await login(worker, { from: `/worker/tasks/${job.id}`, username: E2E_USERS.workerHandPress.username, password: E2E_PASSWORD });
    await worker.getByText('实际数量与计划不一致？上报数量').click();
    await worker.getByLabel('实际完成数量').fill('999');
    await worker.getByLabel('数量修改原因').fill('申报 999 个');
    await worker.getByRole('button', { name: '提交数量审批', exact: true }).click();
    await expect(worker.getByRole('status')).toContainText('数量待审批');
  } finally {
    await context.close();
  }
  await page.goto(`/orders/${fixture.id}#detail-production-records`);
  await expect(page.getByRole('button', { name: '核定并登记完成' })).toBeVisible();
  return fixture.id;
}

test('勾选没有实际生产后按回车不会核准数量，明确驳回回到待生产，合法核准只计薪一次', async ({ page, browser }) => {
  test.setTimeout(180_000);
  await login(page, { from: '/orders' });

  const orderId = await requestQuantity(page, browser);
  await page.getByRole('checkbox', { name: /驳回前已核实没有实际生产/ }).click();
  const reason = page.getByLabel('核定或补登记说明');
  await reason.fill('已核实未生产，请驳回本次误报');
  const posts: string[] = [];
  page.on('request', request => { if (request.method() === 'POST' && request.url().includes(`/orders/${orderId}`)) posts.push(request.url()); });
  await reason.press('Enter');
  // 回车不应产生写入请求；随后的明确驳回是本页第一个提交。
  await page.getByRole('button', { name: '驳回数量申请' }).click();
  await expect.poll(async () => (await jobFacts(orderId)).actions.length).toBeGreaterThan(0);
  expect(await jobFacts(orderId)).toEqual({ status: 'PENDING', completedQty: null, requestedQty: null, orderStatus: 'RELEASED',
    wages: [], actions: ['PRODUCTION_QUANTITY_REJECTED'] });
  expect(posts).toHaveLength(1);

  const approvedId = await requestQuantity(page, browser);
  await page.getByLabel('核定或补登记说明').fill('逐箱核实 999 个');
  await page.getByLabel('核定或补登记说明').press('Enter');
  await expect.poll(async () => (await jobFacts(approvedId)).status).toBe('COMPLETED');
  expect(await jobFacts(approvedId)).toMatchObject({ completedQty: 999, wages: [{ quantity: '999', entries: 1 }], actions: ['PRODUCTION_REGISTERED'] });
});

test('数量待审批时，发货前置条件链接直接定位到生产数量审批', async ({ page, browser }) => {
  test.setTimeout(180_000);
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await login(page, { from: '/orders' });
  const orderId = await requestQuantity(page, browser);
  expect(await jobFacts(orderId)).toMatchObject({ status: 'REQUESTED', orderStatus: 'RELEASED' });

  await page.goto(`/orders/${orderId}`);
  const panel = page.locator('[data-slot="admin-order-decision-panel"]');
  await expect(panel.getByText('暂不能发货：有生产数量待审批')).toBeVisible();
  const link = panel.getByRole('link', { name: '查看发货前置条件' });
  const target = new URL(await link.getAttribute('href') ?? '', page.url()).hash;
  await expect(page.locator(target)).toHaveCount(1);
  await link.click();
  await expect(page).toHaveURL(new RegExp(`/orders/${orderId}${target}$`));
  await expect(page.getByRole('button', { name: '核定并登记完成' })).toBeInViewport();
  expect(errors).toEqual([]);
});

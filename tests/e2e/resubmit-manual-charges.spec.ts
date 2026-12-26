import { randomUUID } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import { E2E_PASSWORD, E2E_USERS, login, withDb } from './_helpers';
import { addDesignToOrder, createStandardDraftFromPage } from './_order-draft';

/** 工单合计、报价、核价记录与收费明细逐行合计。 */
const amounts = (id: string) => withDb(async db => (await db.query<{
  status: string; total: string; quoted: string | null; confirmed: string | null; snapshot: string | null; details: string;
}>(`SELECT o.status::text, o."totalAmount"::text AS total, o."quotedFee"::text AS quoted, o."confirmedFee"::text AS confirmed,
    (SELECT (r.snapshot->'order'->>'quotedFee')::numeric(12,2)::text FROM "OrderPricingRevision" r WHERE r.id=o."quotedPricingRevisionId") AS snapshot,
    ((SELECT COALESCE(SUM(i.subtotal),0) FROM "OrderItem" i WHERE i."orderId"=o.id)
      + (SELECT COALESCE(SUM(g.subtotal),0) FROM "OrderPackagingGroup" g WHERE g."orderId"=o.id)
      + (SELECT COALESCE(SUM(c.amount),0) FROM "OrderCustomerCharge" c WHERE c."orderId"=o.id))::numeric(12,2)::text AS details
  FROM "Order" o WHERE o.id=$1`, [id])).rows[0]!);

async function submitAtLatestQuote(page: Page, id: string, total: string) {
  await page.goto(`/orders/${id}`);
  await page.getByRole('button', { name: '提交工单', exact: true }).click();
  const confirm = page.getByRole('button', { name: '确认最新报价并提交', exact: true });
  await expect(confirm).toBeVisible();
  await expect(page.getByRole('status').filter({ hasText: /最新合计|已知合计/ })).toContainText(total);
  await confirm.click();
}

async function addChargeAndReject(page: Page, id: string) {
  await page.goto(`/orders/${id}`);
  const pricing = page.locator('#detail-pricing-tools');
  if (await pricing.getAttribute('open') === null) await pricing.locator(':scope > summary').click();
  await pricing.locator('summary').filter({ hasText: '添加整单费用' }).click();
  await pricing.getByLabel('费用类型').last().selectOption('OTHER_PACKAGING_FEE');
  await pricing.getByLabel('整单费用金额').last().fill('30');
  await pricing.getByLabel('收费说明', { exact: true }).last().fill('特殊包装');
  await pricing.getByLabel('原因', { exact: true }).last().fill('客户要求加固');
  await pricing.getByRole('button', { name: '添加费用', exact: true }).click();
  await expect.poll(async () => (await amounts(id)).total).toBe('433.00');

  await page.goto(`/orders/${id}`);
  const panel = page.locator('[data-slot="admin-order-decision-panel"]');
  await panel.getByRole('button', { name: '驳回', exact: true }).click();
  await panel.getByRole('textbox', { name: '裁决说明', exact: true }).fill('设计图需重新确认');
  await panel.getByRole('button', { name: '确认驳回工单', exact: true }).click();
  await page.getByRole('alertdialog').getByRole('button', { name: '确认驳回工单', exact: true }).click();
  await expect.poll(async () => (await amounts(id)).status).toBe('REJECTED');
}

test('减免超过其他收费时页面提示上限，工单金额不变；减免到上限可以保存', async ({ page, browser }) => {
  test.setTimeout(240_000);
  const errors: string[] = [];
  const context = await browser.newContext({ baseURL: test.info().project.use.baseURL });
  try {
    const sales = await context.newPage();
    for (const current of [page, sales]) current.on('pageerror', error => errors.push(error.message));
    await login(sales, { username: E2E_USERS.sales.username, password: E2E_PASSWORD, from: '/orders/new' });
    // 2,200 个寄付广东：加工费 396 元，纸箱费 7 元，快递费待核。
    const id = await createStandardDraftFromPage(sales, `减免上限 ${randomUUID().slice(0, 8)}`, 2200);
    await addDesignToOrder(id);
    await submitAtLatestQuote(sales, id, '403.00');
    await expect.poll(async () => await amounts(id)).toMatchObject({ status: 'PENDING_FACTORY', total: '403.00' });
    const submitted = await amounts(id);

    await login(page, { from: `/orders/${id}#commercial-fees` });
    const fees = page.locator('#commercial-fees');
    await fees.locator('summary').filter({ hasText: '添加整单费用' }).click();
    await fees.getByLabel('费用类型').last().selectOption('APPROVED_ADJUSTMENT');
    await fees.getByLabel('整单费用金额').last().fill('-8');
    await fees.getByLabel('收费说明', { exact: true }).last().fill('售后折让');
    await fees.getByLabel('原因', { exact: true }).last().fill('客户协商');
    await fees.getByLabel('审批信息（审批人 / 单号 / 结论）').last().fill('审批单 1');
    await fees.getByRole('button', { name: '添加费用', exact: true }).click();
    await expect(fees.getByRole('alert')).toHaveText('减免会使工单合计低于加工费，减免合计最多 7.00 元，请调整减免金额后重试');
    expect(await amounts(id)).toEqual(submitted);
    await expect(fees.getByLabel('整单费用金额').last()).toHaveValue('-8');
    await fees.getByLabel('整单费用金额').last().fill('-7');
    await fees.getByRole('button', { name: '添加费用', exact: true }).click();
    await expect.poll(() => amounts(id)).toMatchObject({ total: '396.00', quoted: '396.00', details: '396.00' });

    await page.reload();
    await page.getByRole('button', { name: '编辑全部收费', exact: true }).click();
    const editor = page.locator('#admin-fee-editor');
    const amountOf = (name: string) => editor.locator('[data-slot="admin-fee-row"]').filter({ has: page.getByRole('heading', { name: `地址 1 · ${name}`, exact: true }) }).getByLabel('收费金额（元）');
    await amountOf('快递费').fill('0');
    await amountOf('包装耗材费').fill('6');
    await editor.getByLabel('定价依据').fill('核定物流费');
    await expect(editor.getByRole('alert')).toHaveText('减免会使工单合计低于加工费，减免合计最多 6.00 元，请调整减免金额后重试');
    await expect(editor.getByRole('button', { name: '保存收费', exact: true })).toBeDisabled();
    await amountOf('快递费').fill('12');
    await expect(editor.getByRole('alert')).toHaveCount(0);
    await editor.getByRole('button', { name: '保存收费', exact: true }).click();
    await expect.poll(() => amounts(id)).toMatchObject({ status: 'CONFIRMED', total: '407.00', confirmed: '407.00', details: '407.00' });
    expect(errors).toEqual([]);
  } finally { await context.close(); }
});

for (const delivery of ['到付', '寄付'] as const) {
  test(`含 30 元附加费的工单驳回后以${delivery}重提，确认金额、合计与明细一致`, async ({ page, browser }) => {
    test.setTimeout(240_000);
    const errors: string[] = [];
    const context = await browser.newContext({ baseURL: test.info().project.use.baseURL });
    try {
      const sales = await context.newPage();
      for (const current of [page, sales]) current.on('pageerror', error => errors.push(error.message));
      await login(sales, { username: E2E_USERS.sales.username, password: E2E_PASSWORD, from: '/orders/new' });
      // 2,200 个寄付广东：已知合计 403 元，快递费待核。
      const id = await createStandardDraftFromPage(sales, `重提收费 ${randomUUID().slice(0, 8)}`, 2200);
      await addDesignToOrder(id);
      await submitAtLatestQuote(sales, id, '403.00');
      await expect.poll(async () => await amounts(id)).toMatchObject({ status: 'PENDING_FACTORY', total: '403.00', details: '403.00' });
      await login(page, { from: '/orders' });
      await addChargeAndReject(page, id);

      if (delivery === '到付') {
        await sales.goto(`/orders/${id}`);
        await sales.getByRole('button', { name: '标记顺丰到付', exact: true }).click();
        await expect(sales.getByRole('button', { name: '取消顺丰到付', exact: true })).toBeVisible();
        await submitAtLatestQuote(sales, id, '433.00');
        await expect.poll(() => amounts(id)).toEqual({ status: 'CONFIRMED', total: '433.00', quoted: '433.00', confirmed: '433.00', snapshot: '433.00', details: '433.00' });
      } else {
        await submitAtLatestQuote(sales, id, '433.00');
        await expect.poll(() => amounts(id)).toEqual({ status: 'PENDING_FACTORY', total: '433.00', quoted: '433.00', confirmed: null, snapshot: '433.00', details: '433.00' });
        // 页面已停在该工单，只改锚点不会重新加载，须刷新才能看到重提后的状态。
        await page.reload();
        await page.getByRole('button', { name: '编辑全部收费', exact: true }).click();
        const editor = page.locator('#admin-fee-editor');
        await editor.locator('[data-slot="admin-fee-row"]').filter({ has: page.getByRole('heading', { name: '地址 1 · 快递费', exact: true }) })
          .getByLabel('收费金额（元）').fill('12');
        await editor.getByLabel('定价依据').fill('核定快递费');
        await expect(editor).toContainText('445.00');
        await editor.getByRole('button', { name: '保存收费', exact: true }).click();
        await expect.poll(() => amounts(id)).toMatchObject({ status: 'CONFIRMED', total: '445.00', confirmed: '445.00', details: '445.00' });
      }
      await page.goto(`/orders/production?ids=${id}`);
      await expect(page.getByRole('combobox', { name: /局部烫金 · 2200 个/ })).toBeVisible();
      await expect(page.getByText('费用明细与工单合计不一致')).toHaveCount(0);
      expect(errors).toEqual([]);
    } finally { await context.close(); }
  });
}

test('历史 SUBMITTED 工单不提供无法完成的驳回，待工厂确认的工单仍可驳回', async ({ page, browser }) => {
  test.setTimeout(240_000);
  const errors: string[] = [];
  const context = await browser.newContext({ baseURL: test.info().project.use.baseURL });
  try {
    const sales = await context.newPage();
    for (const current of [page, sales]) current.on('pageerror', error => errors.push(error.message));
    await login(sales, { username: E2E_USERS.sales.username, password: E2E_PASSWORD, from: '/orders/new' });
    const ids: string[] = [];
    for (const label of ['历史', '待确认']) {
      // 寄付广东快递费待核，提交后停在待工厂确认。
      if (ids.length) {
        await sales.goto('/orders/new');
        await sales.getByRole('button', { name: '开始新一批', exact: true }).click();
      }
      const id = await createStandardDraftFromPage(sales, `驳回入口${label} ${randomUUID().slice(0, 8)}`, 2200);
      await addDesignToOrder(id);
      await submitAtLatestQuote(sales, id, '403.00');
      await expect.poll(async () => (await amounts(id)).status).toBe('PENDING_FACTORY');
      ids.push(id);
    }
    const [legacy, pending] = ids as [string, string];
    await withDb(db => db.query(`UPDATE "Order" SET status='SUBMITTED' WHERE id=$1`, [legacy]));

    await login(page, { from: `/orders/${legacy}` });
    const panel = page.locator('[data-slot="admin-order-decision-panel"]');
    await expect(panel).toBeVisible();
    await expect(panel.getByRole('button', { name: '驳回', exact: true })).toHaveCount(0);
    expect((await amounts(legacy)).status).toBe('SUBMITTED');

    await page.goto(`/orders/${pending}`);
    await panel.getByRole('button', { name: '驳回', exact: true }).click();
    await panel.getByRole('textbox', { name: '裁决说明', exact: true }).fill('设计图需重新确认');
    await panel.getByRole('button', { name: '确认驳回工单', exact: true }).click();
    await page.getByRole('alertdialog').getByRole('button', { name: '确认驳回工单', exact: true }).click();
    await expect.poll(async () => (await amounts(pending)).status).toBe('REJECTED');
    expect(errors).toEqual([]);
  } finally { await context.close(); }
});

import { writeFileSync } from 'node:fs';
import { expect, test, type Page } from '@playwright/test';
import sharp from 'sharp';
import {
  E2E_PASSWORD,
  E2E_USERS,
  login,
  selectExternalSalesForAdminOrder,
  uniqueSuffix,
  withDb,
} from './_helpers';

type Size = { width: string; height: string };

/** 管理员在建单页勾选改尺寸并核定加工费，返回草稿工单 ID 与所选目录规格。 */
async function createCustomSizeDraft(page: Page, size: Size | null) {
  await login(page, {
    from: '/orders/new',
    username: E2E_USERS.owner.username,
    password: E2E_PASSWORD,
  });
  await selectExternalSalesForAdminOrder(page);
  await page
    .getByRole('textbox', { name: '工单名称', exact: true })
    .fill(`改尺寸打印 ${uniqueSuffix()}`);
  await page
    .getByRole('textbox', { name: '收货地址', exact: true })
    .fill('张先生 13800138000 广东省佛山市南海区测试路1号');
  await page.getByRole('checkbox', { name: /顺丰到付/ }).check({ timeout: 10_000 });
  await page
    .getByRole('group', { name: '工单类型' })
    .getByRole('button', { name: '专版烫金', exact: true })
    .click();
  await page.getByRole('checkbox', { name: '改尺寸（转管理员终价）' }).check();
  if (size) {
    await page.getByRole('spinbutton', { name: '宽度', exact: true }).fill(size.width);
    await page.getByRole('spinbutton', { name: '高度', exact: true }).fill(size.height);
  }
  const processing = page.getByRole('group', { name: '款式加工费', exact: true });
  await processing.getByRole('button', { name: '人工定价', exact: true }).click();
  await processing.getByLabel('本款加工费（元）').fill('880');
  await processing.getByLabel('定价原因').fill('改尺寸核定加工费');
  const packaging = page.getByRole('group', { name: '包装组 1 单价', exact: true });
  await packaging.getByRole('button', { name: '人工定价', exact: true }).click();
  await packaging.getByLabel('包装单价（元 / 袋）').fill('0.1');
  await packaging.getByLabel('定价原因').fill('按常规入袋单价');
  await page.getByRole('button', { name: '保存草稿', exact: true }).click();
  await page.waitForURL(/\/orders\/(?!new\b)[a-z0-9]+$/, { timeout: 45_000 });
  await expect(page.getByRole('button', { name: '提交工单', exact: true })).toBeVisible();
  await page.waitForLoadState('networkidle');
  const id = page.url().split('/').pop()!;
  const item = await withDb(async (db) => (await db.query<{
    specification: string; customSizeRequested: boolean; width: string | null; height: string | null;
  }>(
    `SELECT specification, "customSizeRequested", "actualWidthMm"::text AS width, "actualHeightMm"::text AS height
       FROM "OrderItem" WHERE "orderId"=$1`,
    [id],
  )).rows[0]!);
  return { id, item };
}

/** 补设计图后从详情页提交，再由排单页安排专版师傅并发布。 */
async function submitAndDispatch(page: Page, id: string) {
  const image = await sharp({ create: { width: 64, height: 64, channels: 3, background: 'white' } })
    .png()
    .toBuffer();
  const worker = await withDb(async (db) => {
    await db.query(
      `INSERT INTO "OrderItemDesign" (id,"orderItemId","fileType","fileUrl","fileName","fileSize","uploadedBy")
        SELECT $1,i.id,'IMAGE',$2,'fixture.png',200,o."createdById" FROM "OrderItem" i JOIN "Order" o ON o.id=i."orderId" WHERE o.id=$3`,
      [crypto.randomUUID(), `data:image/png;base64,${image.toString('base64')}`, id],
    );
    return (await db.query<{ id: string }>('SELECT id FROM "User" WHERE username=$1', [E2E_USERS.workerWindmill.username])).rows[0]!;
  });
  await page.goto(`/orders/${id}`);
  await page.getByRole('button', { name: '提交工单', exact: true }).click();
  await page.getByRole('button', { name: '确认最新报价并提交', exact: true }).click();
  await expect(page.getByRole('button', { name: '提交工单', exact: true })).toHaveCount(0, { timeout: 30_000 });
  await page.waitForLoadState('networkidle');
  const submitted = await withDb(async (db) => (await db.query('SELECT status FROM "Order" WHERE id=$1', [id])).rows[0]);
  expect(submitted.status).not.toBe('DRAFT');
  await page.goto(`/orders/production?ids=${id}`);
  await page.getByRole('combobox', { name: /^专版烫金 · / }).selectOption(worker.id);
  await page.getByRole('button', { name: '核对排单' }).click();
  await page.getByRole('button', { name: '发布排单', exact: true }).click();
  await expect(page.getByRole('region', { name: '排单结果' })).toBeVisible({ timeout: 30_000 });
  await page.waitForLoadState('networkidle');
}

async function openPrintSheet(page: Page, id: string) {
  await page.goto(`/print/orders/${id}`);
  await expect(page.locator('html')).toHaveAttribute('data-print-pagination', 'ready');
  return page.locator('.items tbody tr').first().locator('td').nth(1);
}

async function downloadPdf(page: Page, id: string, name: string) {
  const response = await page.request.get(`/api/orders/${id}/pdf`);
  expect(response.status()).toBe(200);
  expect(response.headers()['content-type']).toBe('application/pdf');
  const bytes = await response.body();
  expect(bytes.subarray(0, 5).toString()).toBe('%PDF-');
  const path = test.info().outputPath(`${name}.pdf`);
  writeFileSync(path, bytes);
  await test.info().attach(`${name}.pdf`, { path, contentType: 'application/pdf' });
}

test.describe('改尺寸工单的生产打印件', () => {
  test.describe.configure({ timeout: 150_000 });

  test('专版改尺寸核价并派工后，打印件以实际宽高作为生产尺寸', async ({ page }) => {
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(`${new URL(page.url()).pathname}：${error.message}`));
    const { id, item } = await createCustomSizeDraft(page, { width: '90.5', height: '165' });
    expect(item).toMatchObject({ customSizeRequested: true, width: '90.50', height: '165.00' });
    await submitAndDispatch(page, id);

    const size = await openPrintSheet(page, id);
    await expect(size).toContainText('90.5×165 毫米');
    await expect(size).toContainText('改尺寸');
    await expect(size).toContainText(`原规格 ${item.specification}`);
    await expect(page.locator('.sheet')).toHaveCount(1);
    await downloadPdf(page, id, 'custom-size');
    expect(errors).toEqual([]);
  });

  test('改尺寸留空交工厂核定时，打印件标明尺寸待核定', async ({ page }) => {
    const { id, item } = await createCustomSizeDraft(page, null);
    expect(item).toMatchObject({ customSizeRequested: true, width: null, height: null });
    await submitAndDispatch(page, id);

    const size = await openPrintSheet(page, id);
    await expect(size).toContainText('尺寸待核定');
    await expect(size).toContainText(`原规格 ${item.specification}`);
    await expect(page.locator('.warn').first()).toContainText('改尺寸待核定');
    await downloadPdf(page, id, 'pending-size');
  });
});

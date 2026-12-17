import { randomUUID } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import {
  createSubmittedOrderAsAdmin,
  E2E_PASSWORD,
  E2E_USERS,
  expectNoNextErrorOverlay,
  login,
  withDb,
} from './_helpers';

async function readSaved(orderId: string) {
  return withDb(async (db) => (await db.query(
    `SELECT o."totalAmount"::text AS total, o."priceRevision", o.revision, i.name, i.quantity,
       (SELECT sum(l.quantity)::int FROM "OrderShipmentLine" l WHERE l."orderItemId"=i.id) AS allocated,
       (SELECT c.amount::text FROM "OrderCustomerCharge" c
        JOIN "CustomerChargeCategory" k ON k.id=c."categoryId"
        WHERE c."orderId"=o.id AND k.code='SHIPPING_FEE') AS freight
     FROM "Order" o JOIN "OrderItem" i ON i."orderId"=o.id WHERE o.id=$1`,
    [orderId],
  )).rows);
}

async function requestPendingFreight(page: Page) {
  await page.getByRole('spinbutton', { name: '数量（个）', exact: true }).fill('3000');
  await page.getByRole('button', { name: '保存修改…', exact: true }).click();
  const pricing = page.getByRole('region', { name: '核价结果', exact: true });
  await expect(pricing.getByRole('textbox', { name: '第 1 票运费金额', exact: true })).toBeVisible({ timeout: 30_000 });
  return pricing;
}

test('还原款式后，待补运费随之撤销，保存内容与确认的改动一致', async ({ page }) => {
  test.setTimeout(240_000);
  await login(page, { username: E2E_USERS.owner.username, password: E2E_PASSWORD, from: '/orders/new' });
  const orderId = await createSubmittedOrderAsAdmin(page, `还原款式 ${randomUUID()}`);
  // 准备工单时会刷新页面，WebKit 把中断的请求也报告为页面错误，因此从编辑开始记录。
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const original = await readSaved(orderId);
  expect(original).toHaveLength(1);
  expect(original[0]).toMatchObject({ quantity: 1000, allocated: 1000 });

  const openEditor = async () => {
    await page.getByRole('link', { name: '编辑', exact: true }).click({ timeout: 15_000 });
    await expect(page).toHaveURL(`/orders/${orderId}/edit`, { timeout: 30_000 });
  };
  await openEditor();
  const quantity = page.getByRole('spinbutton', { name: '数量（个）', exact: true });
  let pricing = await requestPendingFreight(page);
  await pricing.getByRole('textbox', { name: '第 1 票运费金额', exact: true }).fill('30');
  await pricing.getByRole('textbox', { name: '第 1 票运费依据', exact: true }).fill('物流商报价单');
  await page.getByRole('button', { name: '还原第 1 款', exact: true }).click();
  await expect(quantity).toHaveValue('1000');
  await expect(pricing).toHaveCount(0);
  await expect(page.getByRole('button', { name: '保存修改…', exact: true })).toBeDisabled();

  // 只改名称再保存，数量和收费保持原值。
  await page.getByRole('textbox', { name: '第 1 款名称', exact: true }).fill('还原后改名');
  await page.getByRole('button', { name: '保存修改…', exact: true }).click();
  const dialog = page.getByRole('alertdialog', { name: '保存工单修改', exact: true });
  await expect(dialog).toContainText('还原后改名', { timeout: 30_000 });
  await expect(dialog).not.toContainText('数量');
  await dialog.getByRole('button', { name: '保存修改', exact: true }).click();
  await expect(page).toHaveURL(`/orders/${orderId}`, { timeout: 30_000 });
  await expect(page.getByTestId('admin-order-detail')).toContainText('还原后改名');
  const renamed = await readSaved(orderId);
  expect(renamed).toEqual([{ ...original[0], name: '还原后改名',
    priceRevision: renamed[0].priceRevision, revision: renamed[0].revision }]);

  // 再次改为 3000 个时重新填写运费，确认框列出数量，保存结果与确认内容一致。
  await openEditor();
  pricing = await requestPendingFreight(page);
  await expect(pricing.getByRole('textbox', { name: '第 1 票运费金额', exact: true })).toHaveValue('');
  await pricing.getByRole('textbox', { name: '第 1 票运费金额', exact: true }).fill('30');
  await pricing.getByRole('textbox', { name: '第 1 票运费依据', exact: true }).fill('物流商报价单');
  await pricing.getByRole('button', { name: '补齐运费并重新核价', exact: true }).click();
  await expect(dialog).toContainText('1000 个 → 3000 个', { timeout: 30_000 });
  await dialog.getByRole('button', { name: '保存修改', exact: true }).click();
  await expect(page).toHaveURL(`/orders/${orderId}`, { timeout: 30_000 });
  const [saved] = await readSaved(orderId);
  expect(saved).toMatchObject({ name: '还原后改名', quantity: 3000, allocated: 3000, freight: '30.00' });
  await expectNoNextErrorOverlay(page);
  expect(errors).toEqual([]);
});

test('保存工单后详情显示已保存提示，放弃修改和刷新页面时不显示', async ({ page }) => {
  test.setTimeout(240_000);
  await login(page, { username: E2E_USERS.owner.username, password: E2E_PASSWORD, from: '/orders/new' });
  const orderId = await createSubmittedOrderAsAdmin(page, `保存提示 ${randomUUID()}`);
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const readRemark = () => withDb(async (db) => (await db.query<{ remark: string | null }>(
    'SELECT remark FROM "Order" WHERE id=$1', [orderId],
  )).rows[0]!.remark);
  const savedNotice = page.getByRole('status').filter({ hasText: '工单已保存' });
  const remark = page.getByRole('textbox', { name: '工单备注', exact: true });
  const openEditor = async () => {
    await page.getByRole('link', { name: '编辑', exact: true }).click({ timeout: 15_000 });
    await expect(page).toHaveURL(`/orders/${orderId}/edit`, { timeout: 30_000 });
    await expect(remark).toBeEnabled();
  };

  // 连续保存两次，每次都要有提示；提示读取后地址恢复为普通详情地址。
  for (const text of ['周五前送到', '周五前送到，送货前先电话联系']) {
    await openEditor();
    await remark.fill(text);
    await page.getByRole('button', { name: '保存修改…', exact: true }).click();
    const dialog = page.getByRole('alertdialog', { name: '保存工单修改', exact: true });
    await expect(dialog).toContainText(text, { timeout: 30_000 });
    await dialog.getByRole('button', { name: '保存修改', exact: true }).click();
    await expect(page.getByTestId('admin-order-detail')).toContainText(text, { timeout: 30_000 });
    expect(await readRemark()).toBe(text);
    await expect(savedNotice).toBeVisible();
    await expect(page).toHaveURL(`/orders/${orderId}`);
  }

  await openEditor();
  await remark.fill('不保存的备注');
  await page.getByRole('button', { name: '放弃', exact: true }).click();
  await page.getByRole('alertdialog').getByRole('button', { name: '放弃修改并离开', exact: true }).click();
  await expect(page.getByTestId('admin-order-detail')).toContainText('送货前先电话联系', { timeout: 30_000 });
  await expect(savedNotice).toHaveCount(0);
  await page.reload();
  await expect(page.getByTestId('admin-order-detail')).toContainText('送货前先电话联系');
  await expect(savedNotice).toHaveCount(0);
  expect(await readRemark()).toBe('周五前送到，送货前先电话联系');
  await expectNoNextErrorOverlay(page);
  expect(errors).toEqual([]);
});

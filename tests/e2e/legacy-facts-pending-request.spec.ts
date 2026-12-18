import { randomUUID } from 'node:crypto';
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { addDesignToOrder, createStandardDraftFromPage } from './_order-draft';
import { E2E_PASSWORD, E2E_USERS, login, submitDraftOrderAndWait, withDb } from './_helpers';

const NOTICE = '工单有待审核申请，补录后原申请不能再批准。请先批准或拒绝申请，再补录。';
const facts = (id: string) => withDb(async db => (await db.query<{ revision: number; due: string | null; groups: number; request: string | null }>(
  `SELECT revision, to_char("promisedDate",'YYYY-MM-DD') AS due,
    (SELECT count(*)::int FROM "OrderPackagingGroup" WHERE "orderId"=$1) AS groups,
    (SELECT status::text FROM "OrderChangeRequest" WHERE "orderId"=$1) AS request FROM "Order" WHERE id=$1`, [id])).rows[0]!);

async function expectReadable(page: Page) {
  for (const [width, height, colorScheme] of [[375, 667, 'light'], [375, 667, 'dark'], [1280, 800, 'dark'], [1280, 800, 'light']] as const) {
    await page.setViewportSize({ width, height });
    await page.emulateMedia({ colorScheme, reducedMotion: 'reduce' });
    await page.evaluate(theme => {
      localStorage.setItem('erp-theme', theme);
      document.documentElement.classList.toggle('dark', theme === 'dark');
      document.documentElement.dataset.theme = theme;
      document.documentElement.style.colorScheme = theme;
    }, colorScheme);
    const notice = page.getByRole('status').filter({ hasText: NOTICE });
    await notice.scrollIntoViewIfNeeded();
    await expect.poll(() => page.evaluate(() => document.getAnimations().filter(animation => animation.playState === 'running' || animation.pending).length)).toBe(0);
    expect(await notice.evaluate(element => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(1);
    expect((await new AxeBuilder({ page }).include('[role="status"]').withTags(['wcag2a', 'wcag2aa']).analyze()).violations).toEqual([]);
  }
}

test('补录生产资料被拒绝后，已选工艺、每包数量和包装方式仍保留，改正后可以保存', async ({ page, browser }) => {
  test.setTimeout(240_000);
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await login(page, { username: E2E_USERS.sales.username, password: E2E_PASSWORD, from: '/orders/new' });
  const id = await createStandardDraftFromPage(page, `补录两款 ${randomUUID().slice(0, 8)}`, 1000);
  await addDesignToOrder(id);
  await page.goto(`/orders/${id}`);
  await submitDraftOrderAndWait(page);
  // 模拟缺少工艺和包装组、记录过 150 元包装费的两款历史工单，只在隔离库改写。
  await withDb(async db => {
    await db.query('DELETE FROM "OrderPackagingGroup" WHERE "orderId"=$1', [id]);
    await db.query(`INSERT INTO "OrderItem" SELECT (jsonb_populate_record(NULL::"OrderItem",
        to_jsonb(i) || jsonb_build_object('id', i.id || '-second', 'sequence', 2, 'fig', i.fig + 1))).*
      FROM "OrderItem" i WHERE i."orderId"=$1 AND i.sequence=1`, [id]);
    await db.query('UPDATE "OrderItem" SET craft=NULL, pack=NULL WHERE "orderId"=$1', [id]);
    await db.query('UPDATE "Order" SET "packagingAmount"=150, "packageRequirement"=NULL WHERE id=$1', [id]);
  });
  expect(await facts(id)).toMatchObject({ groups: 0 });

  const context = await browser.newContext({ baseURL: test.info().project.use.baseURL });
  try {
    const admin = await context.newPage();
    admin.on('pageerror', error => errors.push(error.message));
    await login(admin, { username: E2E_USERS.owner.username, password: E2E_PASSWORD, from: `/orders/${id}/edit` });
    const form = admin.locator('form').filter({ has: admin.getByRole('heading', { name: '补录生产资料', exact: true }) });
    const crafts = form.getByRole('combobox', { name: /^工艺/ });
    const packs = form.getByRole('spinbutton', { name: /^每包数量/ });
    const mode = form.getByRole('combobox', { name: /^包装方式/ });
    await expect(crafts).toHaveCount(2);
    await crafts.nth(0).selectOption('PARTIAL');
    await crafts.nth(1).selectOption('FULL');
    await packs.nth(0).fill('10');
    await packs.nth(1).fill('20');
    await mode.selectOption('UNPACKED');
    await form.getByRole('button', { name: '保存生产资料', exact: true }).click();
    await expect(form.getByRole('alert')).toHaveText('原单记录了包装费，不能补录为不包装，请先核对费用或选择实际包装方式');
    expect(await facts(id)).toMatchObject({ groups: 0 });
    await expect(crafts.nth(0)).toHaveValue('PARTIAL');
    await expect(crafts.nth(1)).toHaveValue('FULL');
    await expect(packs.nth(0)).toHaveValue('10');
    await expect(packs.nth(1)).toHaveValue('20');
    await expect(mode).toHaveValue('UNPACKED');

    await mode.selectOption('SINGLE_STYLE');
    await form.getByRole('button', { name: '保存生产资料', exact: true }).click();
    await expect.poll(() => facts(id)).toMatchObject({ groups: 2 });
    expect(await withDb(async db => (await db.query<{ craft: string; units: number }>(
      `SELECT i.craft::text, l."unitsPerBag" AS units FROM "OrderItem" i
         JOIN "OrderPackagingGroupLine" l ON l."orderItemId"=i.id WHERE i."orderId"=$1 ORDER BY i.sequence`, [id])).rows))
      .toEqual([{ craft: 'PARTIAL', units: 10 }, { craft: 'FULL', units: 20 }]);
    await expect(form).toHaveCount(0, { timeout: 30_000 });
    await expect(admin.getByRole('status').filter({ hasText: '生产资料已保存' })).toBeVisible();
  } finally { await context.close(); }
  expect(errors).toEqual([]);
});

test('历史工单有待审核交期申请时先处理申请，再补录包装资料', async ({ page, browser }) => {
  test.setTimeout(240_000);
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await login(page, { username: E2E_USERS.sales.username, password: E2E_PASSWORD, from: '/orders/new' });
  const id = await createStandardDraftFromPage(page, `补录资料 ${randomUUID().slice(0, 8)}`, 1000);
  await addDesignToOrder(id);
  await page.goto(`/orders/${id}`);
  await submitDraftOrderAndWait(page);
  // 没有逐款包装记录的历史工单不能从现有页面建立，只在隔离库删去包装组。
  await withDb(db => db.query('DELETE FROM "OrderPackagingGroup" WHERE "orderId"=$1', [id]));

  const context = await browser.newContext({ baseURL: test.info().project.use.baseURL });
  try {
    // 管理员先打开补录表单，销售随后提交申请，模拟没有刷新的页面。
    const admin = await context.newPage();
    admin.on('pageerror', error => errors.push(error.message));
    await login(admin, { username: E2E_USERS.owner.username, password: E2E_PASSWORD, from: `/orders/${id}/edit` });
    const form = admin.locator('form').filter({ has: admin.getByRole('heading', { name: '补录生产资料', exact: true }) });
    await form.getByLabel(/^包装方式/).selectOption('SINGLE_STYLE');

    await page.reload();
    const section = page.locator('#change-request');
    await section.getByLabel(/^修改类别/).selectOption('DUE_DATE');
    await section.getByLabel(/^新的承诺交期/).fill('2027-02-02');
    await section.getByLabel('修改原因', { exact: true }).fill('客户推迟收货');
    await section.getByRole('button', { name: /^提交修改申请/ }).click();
    await expect(page.getByRole('button', { name: '撤回申请', exact: true })).toBeVisible();
    const before = await facts(id);
    expect(before).toMatchObject({ due: null, groups: 0, request: 'PENDING' });

    await form.getByRole('button', { name: '保存生产资料', exact: true }).click();
    await expect(form.getByRole('alert')).toHaveText('工单有待审核申请，请先处理申请，再补录生产资料');
    expect(await facts(id)).toEqual(before);

    await admin.reload();
    await expect(admin.getByText(NOTICE, { exact: true })).toBeVisible();
    await expect(form).toHaveCount(0);
    await expectReadable(admin);
    await admin.getByRole('link', { name: '查看并处理申请', exact: true }).click();
    await expect(admin).toHaveURL(new RegExp(`/orders/${id}$`));

    await admin.getByRole('button', { name: '批准变更', exact: true }).click();
    await admin.getByRole('alertdialog').getByRole('button', { name: '批准', exact: true }).click();
    await expect.poll(() => facts(id)).toMatchObject({ due: '2027-02-02', groups: 0, request: 'APPROVED' });

    await admin.goto(`/orders/${id}/edit`);
    await expect(admin.getByText(NOTICE, { exact: true })).toHaveCount(0);
    await form.getByLabel(/^包装方式/).selectOption('SINGLE_STYLE');
    await form.getByRole('button', { name: '保存生产资料', exact: true }).click();
    await expect.poll(() => facts(id)).toMatchObject({ due: '2027-02-02', groups: 1, request: 'APPROVED' });
    // 资料补齐后表单移除，编辑页和详情页都要保留保存结果。
    const result = admin.getByRole('status').filter({ hasText: '生产资料已保存' });
    await expect(form).toHaveCount(0, { timeout: 30_000 });
    await expect(result).toBeInViewport();

    await withDb(db => db.query('DELETE FROM "OrderPackagingGroup" WHERE "orderId"=$1', [id]));
    await admin.goto(`/orders/${id}`);
    const records = admin.locator('#detail-production-records');
    if (await records.getAttribute('open') === null) await records.locator(':scope > summary').click();
    await form.getByLabel(/^包装方式/).selectOption('SINGLE_STYLE');
    await form.getByRole('button', { name: '保存生产资料', exact: true }).click();
    await expect.poll(() => facts(id)).toMatchObject({ groups: 1 });
    await expect(form).toHaveCount(0, { timeout: 30_000 });
    await expect(result).toBeInViewport();
  } finally { await context.close(); }
  expect(errors).toEqual([]);
});

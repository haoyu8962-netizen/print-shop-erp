import { randomUUID } from 'node:crypto';
import AxeBuilder from '@axe-core/playwright';
import sharp from 'sharp';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { E2E_PASSWORD, E2E_USERS, login, selectExternalSalesForAdminOrder, withDb } from './_helpers';

const RETIRED_PAPER = '230g金葱';
const PAPER_ISSUE = '金葱纸 230g 已停用或缺货，请重新选择纸张';

type DraftItem = { paperType: string | null; paperWeightGsm: number | null; specification: string | null; quantity: number };

async function setPaperActive(isActive: boolean) {
  await withDb((db) => db.query(
    `UPDATE "Material" SET "isActive"=$1 WHERE category='PAPER' AND name=$2`, [isActive, RETIRED_PAPER]));
}

type ProofItem = DraftItem & { frontFoilColors: string[] };

/** 读取本机保存的打样款式；尚未保存时返回 null。 */
async function storedProofItem(page: Page): Promise<ProofItem | null> {
  return page.evaluate(() => {
    const key = Object.keys(sessionStorage).find((name) => name.startsWith('workbench-sample:v1:'));
    const draft = key && JSON.parse(sessionStorage.getItem(key)!) as { purpose: string; item: ProofItem };
    if (!draft || draft.purpose !== 'PROOF') return null;
    const { paperType, paperWeightGsm, specification, quantity, frontFoilColors } = draft.item;
    return { paperType, paperWeightGsm, specification, quantity, frontFoilColors };
  });
}

/** 读取本机保存的草稿款式；尚未保存时返回空数组。 */
async function storedItems(page: Page, customName: string): Promise<DraftItem[]> {
  return page.evaluate((name) => {
    for (const value of Object.values(localStorage)) {
      if (typeof value !== 'string' || !value.includes(name)) continue;
      const draft = JSON.parse(value) as { values: { items: DraftItem[] } };
      return draft.values.items.map(({ paperType, paperWeightGsm, specification, quantity }) =>
        ({ paperType, paperWeightGsm, specification, quantity }));
    }
    return [];
  }, customName);
}

const issueNotice = (page: Page) => page.getByRole('status', { name: /^第 \d+ 款：/ });

async function expectErrorsAccessible(page: Page, notice: Locator, screenshot: string) {
  const viewport = page.viewportSize()!;
  const material = page.getByRole('region', { name: '材料', exact: true });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  for (const [width, height] of [[375, 667], [1280, 800]]) {
    await page.setViewportSize({ width, height });
    for (const theme of ['light', 'dark']) {
      await page.evaluate((value) => document.documentElement.classList.toggle('dark', value === 'dark'), theme);
      await expect.poll(() => page.evaluate(() => document.getAnimations()
        .filter((animation) => animation.playState === 'running' || animation.pending).length)).toBe(0);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
      const { violations } = await new AxeBuilder({ page })
        .include('main [data-slot="action-notice"]').include('section[aria-label="材料"]')
        .withTags(['wcag2a', 'wcag2aa', 'wcag21aa']).analyze();
      expect(violations).toEqual([]);
      await notice.screenshot({ path: test.info().outputPath(`${screenshot}-notice-${theme}-${width}.png`) });
      await material.screenshot({ path: test.info().outputPath(`${screenshot}-material-${theme}-${width}.png`) });
    }
  }
  await page.evaluate(() => document.documentElement.classList.remove('dark'));
  await page.setViewportSize(viewport);
}

test.afterEach(() => setPaperActive(true));

test('外部销售恢复的草稿使用已停用纸张时保留原选择并提示重选', async ({ page }) => {
  test.setTimeout(150_000);
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.route((url) => url.hostname.endsWith('.aliyuncs.com'), (route) =>
    route.request().method() === 'PUT' ? route.abort('failed') : route.continue());
  await login(page, { username: E2E_USERS.sales.username, password: E2E_PASSWORD, from: '/orders/new' });
  const name = `停用纸张草稿 ${randomUUID()}`;
  const form = page.locator('[data-slot="order-form-b"]');
  const papers = form.getByRole('group', { name: '纸张材质', exact: true });
  await page.getByRole('textbox', { name: '工单名称', exact: true }).fill(name);
  await papers.getByRole('button', { name: '金葱纸', exact: true }).click();
  await form.getByRole('spinbutton', { name: '数量', exact: true }).fill('1500');
  await form.getByRole('textbox', { name: '收货地址', exact: true }).fill('张三 13800138000 广东省佛山市南海区测试路1号');
  const original = [{ paperType: RETIRED_PAPER, paperWeightGsm: 230, specification: '大号封90×165', quantity: 1500 }];
  await expect.poll(() => storedItems(page, name)).toEqual(original);

  await setPaperActive(false);
  const notice = issueNotice(page);
  for (let visit = 0; visit < 2; visit += 1) {
    await page.reload();
    await expect(page.getByRole('textbox', { name: '工单名称', exact: true })).toHaveValue(name);
    await expect(papers.getByRole('button', { name: '红卡纸', exact: true })).toBeEnabled();
    await expect(papers.getByRole('button', { pressed: true })).toHaveCount(0);
    await expect(papers).toHaveAccessibleDescription(new RegExp(PAPER_ISSUE));
    await expect(notice).toContainText(`第 1 款：${PAPER_ISSUE}`);
    expect(await storedItems(page, name)).toEqual(original);
  }
  await expectErrorsAccessible(page, notice, 'retired-paper');

  // 修改其他参数不能连带更换纸张，提交时说明原因并定位到纸张。
  await form.getByRole('group', { name: '正面烫金颜色', exact: true }).getByRole('button', { name: '红金', exact: true }).click();
  await expect(papers).toHaveAccessibleDescription(new RegExp(PAPER_ISSUE));
  await expect.poll(() => storedItems(page, name)).toEqual(original);
  await form.locator('input[type="file"]').first().setInputFiles({ name: 'design.png', mimeType: 'image/png',
    buffer: await sharp({ create: { width: 64, height: 64, channels: 3, background: 'white' } }).png().toBuffer() });
  const submit = page.getByRole('button', { name: '创建并提交', exact: true });
  const review = page.getByRole('dialog');
  await submit.click();
  await expect(page.locator('[data-slot="order-form-errors"]').getByRole('button')).toHaveText([`第 1 款：${PAPER_ISSUE}`]);
  await expect(papers.getByRole('button').first()).toBeFocused();
  await expect(review).toHaveCount(0);

  await papers.getByRole('button', { name: '红卡纸', exact: true }).click();
  await expect(notice).toHaveCount(0);
  await expect(page.locator('[data-slot="order-form-errors"]')).toHaveCount(0);
  const weight = form.getByRole('group', { name: '克重', exact: true }).getByRole('button', { pressed: true });
  const grams = Number.parseInt(await weight.innerText(), 10);
  await expect(submit).toBeEnabled();
  await submit.click();
  await expect(review).toContainText(`红卡纸 ${grams}g`);
  await review.getByRole('button', { name: /^(确认提交并申请核价|确认无误，提交)$/ }).click();
  await expect.poll(() => withDb(async (db) => (await db.query(
    `SELECT i."paperType",i."paperWeightGsm",i."frontFoilColors" FROM "OrderItem" i JOIN "Order" o ON o.id=i."orderId"
     WHERE o."customName"=$1`, [name])).rows), { timeout: 30_000 })
    .toEqual([{ paperType: `${grams}g红卡`, paperWeightGsm: grams, frontFoilColors: ['亚金', '红色'] }]);
  expect(errors).toEqual([]);
});

test('管理员恢复多规格草稿后，保存草稿前须先为整个设计款重选纸张', async ({ page }) => {
  test.setTimeout(150_000);
  await login(page, { username: E2E_USERS.owner.username, password: E2E_PASSWORD, from: '/orders/new' });
  const name = `停用纸张多规格草稿 ${randomUUID()}`;
  const form = page.locator('[data-slot="order-form-b"]');
  const papers = form.getByRole('group', { name: '纸张材质', exact: true });
  await selectExternalSalesForAdminOrder(page);
  await page.getByRole('textbox', { name: '工单名称', exact: true }).fill(name);
  await form.getByRole('textbox', { name: '收货地址', exact: true }).fill('张三 13800138000 广东省佛山市南海区测试路1号');
  await form.getByRole('group', { name: '工单类型', exact: true }).getByRole('button', { name: '专版烫金', exact: true }).click();
  await papers.getByRole('button', { name: '金葱纸', exact: true }).click();
  await form.getByRole('button', { name: '＋ 添加规格', exact: true }).click();
  const specifications = form.getByRole('group', { name: '规格', exact: true });
  await specifications.getByRole('button', { name: '中号封', exact: true }).click();
  const selected = (paperType: string, paperWeightGsm: number, items: DraftItem[]) =>
    items.map((item) => ({ ...item, paperType, paperWeightGsm }));
  await expect.poll(async () => (await storedItems(page, name)).map((item) => `${item.paperType} ${item.specification}`))
    .toEqual([expect.stringMatching(/^230g金葱 大号/), expect.stringMatching(/^230g金葱 中号/)]);
  const original = await storedItems(page, name);

  await setPaperActive(false);
  await page.reload();
  await page.getByRole('button', { name: '恢复本地草稿', exact: true }).click();
  const notice = issueNotice(page);
  await expect(notice).toContainText(`第 1 款：${PAPER_ISSUE}`);
  await expect(notice).toContainText('共 2 项需要重选');
  await expect(form.getByRole('group', { name: '克重', exact: true })).toContainText('选择纸张后显示可选克重');
  await notice.getByRole('button', { name: '重新选择', exact: true }).click();
  await expect(papers.getByRole('button', { disabled: false }).first()).toBeFocused();
  await expect.poll(() => storedItems(page, name)).toEqual(original);
  const save = page.getByRole('button', { name: '保存草稿', exact: true });
  await save.click();
  await expect(papers.getByRole('button', { disabled: false }).first()).toBeFocused();
  await expect(page.getByText(/请上传设计图/)).toHaveCount(0);
  await expect(page).toHaveURL(/\/orders\/new/);
  expect(await withDb(async (db) => (await db.query('SELECT 1 FROM "Order" WHERE "customName"=$1', [name])).rowCount)).toBe(0);

  await papers.getByRole('button', { name: '艳红珠光纸', exact: true }).click();
  await expect(notice).toHaveCount(0);
  await expect(save).toBeEnabled();
  await save.click();
  const saved = () => withDb(async (db) => (await db.query<DraftItem>(
    `SELECT i."paperType",i."paperWeightGsm",i.specification,i.quantity FROM "OrderItem" i JOIN "Order" o ON o.id=i."orderId"
     WHERE o."customName"=$1 ORDER BY i.fig`, [name])).rows);
  await expect.poll(saved, { timeout: 30_000 }).toHaveLength(2);
  const rows = await saved();
  expect(rows).toEqual(selected(rows[0]!.paperType!, rows[0]!.paperWeightGsm!, original));
  expect(rows[0]!.paperType).toContain('珠光艳闪');
});

for (const remaining of ['没有其他可用的空白封纸张', '还有其他可用的空白封纸张'] as const) {
  test(`工作台报价后纸张停用，${remaining}时不带入建单，也不写入本机草稿`, async ({ page }) => {
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await login(page, { username: E2E_USERS.sales.username, password: E2E_PASSWORD, from: '/workbench' });
    const create = page.getByRole('button', { name: '按此款式新建工单', exact: true });
    const papers = page.getByRole('group', { name: '纸张材质', exact: true });
    await papers.getByRole('button', { name: '艳红珠光纸', exact: true }).click();
    await page.getByRole('group', { name: '克重', exact: true }).getByRole('button', { name: '160g', exact: true }).click();
    await expect(page.getByRole('region', { name: '报价计算', exact: true }).locator('p.text-3xl')).toContainText('¥', { timeout: 30_000 });
    const retired = await withDb(async (db) => (await db.query<{ id: string }>(
      `UPDATE "Material" SET "isActive"=false WHERE category='PAPER' AND "isActive"
         AND (name='160g珠光艳闪' OR ($1 AND name !~ '铜版纸|双铜纸')) RETURNING id`,
      [remaining === '没有其他可用的空白封纸张'])).rows.map((row) => row.id));
    try {
      await create.click();
      await expect(page).toHaveURL(/\/orders\/new\?fromWorkbench=/);
      const transfer = page.getByRole('region', { name: '带入报价条件', exact: true });
      await expect(transfer.getByRole('alert')).toContainText('产品资料已变更，请返回工作台重新选择');
      expect(await page.evaluate(() => Object.values(localStorage).filter((value) => value.includes('珠光艳闪')))).toEqual([]);
      await transfer.getByRole('button', { name: '返回工作台', exact: true }).click();
      await expect(page).toHaveURL(/\/workbench$/);
      expect(errors).toEqual([]);
    } finally {
      await withDb((db) => db.query('UPDATE "Material" SET "isActive"=true WHERE id=ANY($1::text[])', [retired]));
    }
  });
}

for (const entry of ['恢复打样草稿', '恢复普通单草稿后改为打样'] as const) {
  test(`${entry}时保留已停用的纸张，重选后才能核对费用并保存`, async ({ page }) => {
    test.setTimeout(150_000);
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await login(page, { username: E2E_USERS.sales.username, password: E2E_PASSWORD, from: '/orders/new' });
    const name = `停用纸张打样 ${randomUUID()}`;
    const papers = page.getByRole('group', { name: '纸张材质', exact: true });
    const proof = page.getByRole('button', { name: '打样', exact: true });
    await page.getByRole('textbox', { name: '工单名称', exact: true }).fill(name);
    if (entry === '恢复打样草稿') {
      await proof.click();
      await papers.getByRole('button', { name: '金葱纸', exact: true }).click();
      await expect.poll(async () => (await storedProofItem(page))?.paperType).toBe(RETIRED_PAPER);
    } else {
      await papers.getByRole('button', { name: '金葱纸', exact: true }).click();
      await expect.poll(async () => (await storedItems(page, name))[0]?.paperType).toBe(RETIRED_PAPER);
    }

    await setPaperActive(false);
    await page.reload();
    if (entry === '恢复普通单草稿后改为打样') await proof.click();
    await expect(page.getByRole('heading', { name: '打样工单', exact: true })).toBeVisible();
    await expect.poll(async () => (await storedProofItem(page))?.paperType).toBe(RETIRED_PAPER);
    const original = (await storedProofItem(page))!;
    expect(original).toMatchObject({ paperWeightGsm: 230, specification: '大号封90×165' });

    // 修改颜色不能连带更换纸张，页面和本机草稿都保留原选择。
    const colors = page.getByRole('group', { name: '正面烫金颜色', exact: true });
    await colors.getByRole('button', { name: '红金', exact: true }).click();
    await expect.poll(async () => (await storedProofItem(page))?.frontFoilColors).toEqual([...original.frontFoilColors, '红色']);
    expect(await storedProofItem(page)).toEqual({ ...original, frontFoilColors: [...original.frontFoilColors, '红色'] });
    await expect(papers.getByRole('button', { pressed: true })).toHaveCount(0);
    await expect(papers).toHaveAccessibleDescription(PAPER_ISSUE);
    const notice = page.getByRole('status', { name: PAPER_ISSUE, exact: true });
    await expect(notice).toBeVisible();
    if (entry === '恢复打样草稿') await expectErrorsAccessible(page, notice, 'retired-paper-proof');
    const firstPaper = papers.getByRole('button', { disabled: false }).first();
    await notice.getByRole('button', { name: '重新选择', exact: true }).click();
    await expect(firstPaper).toBeFocused();

    // 重选之前核对费用只定位到纸张，不能保存。
    await page.getByLabel('收货地址', { exact: true }).fill('张三 13800138000 广东省佛山市南海区测试路1号');
    await expect(page.getByLabel('收货人', { exact: true })).toHaveValue('张三');
    const quote = page.getByRole('button', { name: '核对费用', exact: true });
    const save = page.getByRole('button', { name: '保存工单', exact: true });
    await quote.click();
    await expect(firstPaper).toBeFocused();
    await expect(save).toBeDisabled();

    await papers.getByRole('button', { name: '红卡纸', exact: true }).click();
    await expect(notice).toHaveCount(0);
    await expect(papers).toHaveAccessibleDescription('');
    const grams = Number.parseInt(await page.getByRole('group', { name: '克重', exact: true })
      .getByRole('button', { pressed: true }).innerText(), 10);
    await quote.click();
    await expect(save).toBeEnabled({ timeout: 30_000 });
    await save.click();
    await expect.poll(() => withDb(async (db) => (await db.query(
      `SELECT o.status::text,o.purpose::text,i."paperType",i."paperWeightGsm",i.specification,i."frontFoilColors"
       FROM "OrderItem" i JOIN "Order" o ON o.id=i."orderId" WHERE o."customName"=$1`, [name])).rows), { timeout: 30_000 })
      .toEqual([{ status: 'DRAFT', purpose: 'PROOF', paperType: `${grams}g红卡`, paperWeightGsm: grams,
        specification: original.specification, frontFoilColors: [...original.frontFoilColors, '红色'] }]);
    expect(errors).toEqual([]);
  });
}

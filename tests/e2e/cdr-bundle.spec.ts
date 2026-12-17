import { createHash } from 'node:crypto';
import { test, expect, type Page } from '@playwright/test';
import {
  E2E_PASSWORD,
  E2E_USERS,
  getUserIdByUsername,
  login,
  seedCdrOrder,
  withDb,
} from './_helpers';

// P0 #7 CDR 汇总下载 — golden path E2E。
//
// 走完整 foreman flow：登录 → /foreman/cdr → 看到当天 1 条 CDR 工单
// → 全选 → 生成下载包 → 看到成功提示 + downloadUrl + 存储未就绪警告。
// 然后访问 downloadUrl，断言 mock-mode 下以通用运维文案返回 503，
// 不向用户泄露具体的存储供应商或配置细节。
//
// CRON_SECRET 用了同一份 .env；CDR 路由不需要登录态（256-bit 随机 token
// + Proxy 排除 api/cdr）。

test.describe('CDR 汇总下载 — golden path', () => {
  test('foreman 选 1 条 CDR 工单 → 生成 mock 下载包 → /api/cdr/bundles/[id] 返 503', async ({
    page,
    request,
  }) => {
    test.setTimeout(60_000);

    const salesUserId = await getUserIdByUsername(E2E_USERS.sales.username);
    const { orderId, orderNo } = await seedCdrOrder({
      submitterId: salesUserId,
      cdrCount: 2,
    });

    await login(page, {
      from: '/foreman/cdr',
      username: E2E_USERS.foreman.username,
      password: E2E_PASSWORD,
    });
    await expect(page).toHaveURL(/\/foreman\/cdr/);

    // 候选工单表里看到 seeded 工单（按 orderNo 锁定）
    await expect(page.getByText(orderNo)).toBeVisible({ timeout: 10_000 });

    // 全选已是默认（CreateBundleForm 初始 selected = all）
    // 提交"生成下载包"
    await page.getByRole('button', { name: /^生成下载包$/ }).click();

    // 成功提示 + downloadUrl 出现
    await expect(page.getByText(/已生成 \d+ 个 CDR 文件的下载包/)).toBeVisible({
      timeout: 10_000,
    });
    // 文件存储未配置时显示可执行的业务提示。
    await expect(
      page.getByText(/下载功能暂不可用|文件存储尚未配置/).first(),
    ).toBeVisible();

    // success banner 里的 link：href = 绝对 URL（含 host），文本也是
    // 绝对 URL —— "复制链接地址"和"复制文字"得到一致结果（Codex
    // round 120 medium：split-origin 部署下 relativePath href 会被
    // 浏览器解到当前 admin 域而非公网域）。
    const downloadLink = page
      .locator('a[href*="/api/cdr/bundles/"]')
      .first();
    await expect(downloadLink).toBeVisible();
    const downloadHref = await downloadLink.getAttribute('href');
    expect(downloadHref).toMatch(/^https?:\/\/.+\/api\/cdr\/bundles\/[A-Za-z0-9_-]{43}$/);
    const linkText = await downloadLink.textContent();
    expect(linkText).toBe(downloadHref);
    // 提取 path 部分用于真访问
    const url = new URL(downloadHref!);
    const relativePath = url.pathname;
    expect(relativePath).toMatch(/^\/api\/cdr\/bundles\/[A-Za-z0-9_-]{43}$/);

    // 真去访问 downloadUrl —— mock-mode zipFileUrl 形如 mock://...，
    // 路由识别后返 503（不是 404，不是 redirect 到 mock://）。
    const res = await request.get(relativePath);
    expect(res.status()).toBe(503);
    const body = await res.json();
    expect(body.error).toBe('CDR 下载暂不可用，请联系管理员');

    // 不存在的 token → 404（与“过期”不区分文案）。
    const fake = await request.get(
      `/api/cdr/bundles/${'B'.repeat(43)}`,
    );
    expect(fake.status()).toBe(404);
    const fakeBody = await fake.json();
    expect(fakeBody.error).toMatch(/链接已失效或不存在/);

    // session 未认证也能访问下载路由（Proxy 已排除 api/cdr）
    // —— 这是 SPEC §3.5 设计意图：外协方拿链接直下，无登录态。
    void orderId;
  });
});

test.describe('CDR 汇总下载 — 下载次数', () => {
  const token = 'e2eCdrCount'.padEnd(43, 'x');
  const id = 'e2e-cdr-count';
  const href = `/api/cdr/bundles/${token}`;
  const removeBundle = () => withDb((db) => db.query('DELETE FROM "DesignBundle" WHERE id = $1', [id]));

  test.beforeEach(async () => {
    const ownerId = await getUserIdByUsername(E2E_USERS.owner!.username);
    await removeBundle();
    // 下载包已上传，但测试环境没有配置文件存储。
    await withDb((db) => db.query(
      `INSERT INTO "DesignBundle" (id, "createdById", "dateRangeFrom", "dateRangeTo", "orderIds", "designIds", "zipFileUrl", "zipObjectKey", "downloadUrl", "accessTokenHash", status, "expiresAt", "createdAt")
       VALUES ($1, $2, now() AT TIME ZONE 'UTC', now() AT TIME ZONE 'UTC', '{}', '{}', 'https://files.example.test/cdr.zip', $3, '', $4, 'READY', (now() AT TIME ZONE 'UTC') + interval '1 hour', now() AT TIME ZONE 'UTC')`,
      [id, ownerId, `bundles/${id}.zip`, createHash('sha256').update(token).digest('hex')],
    ));
  });
  test.afterEach(removeBundle);

  const downloads = () => withDb(async (db) => (await db.query<{ downloadCount: number }>(
    'SELECT "downloadCount" FROM "DesignBundle" WHERE id = $1', [id])).rows[0]!.downloadCount);

  test('没有给出下载地址时不计下载次数，管理页同样显示 0 次', async ({ page, request }) => {
    const unavailable = await request.get(href, { maxRedirects: 0 });
    expect(unavailable.status()).toBe(503);
    expect(unavailable.headers().location).toBeUndefined();
    expect(await downloads()).toBe(0);

    await withDb((db) => db.query(`UPDATE "DesignBundle" SET "zipFileUrl" = 'mock://bundle/count.zip' WHERE id = $1`, [id]));
    expect((await request.get(href, { maxRedirects: 0 })).status()).toBe(503);
    expect(await downloads()).toBe(0);

    await login(page, { from: '/foreman/cdr', username: E2E_USERS.owner!.username, password: E2E_PASSWORD });
    const table = page.getByRole('region', { name: 'CDR 下载包历史' }).getByRole('table');
    const column = (await table.getByRole('columnheader').allTextContents()).findIndex((text) => text.includes('下载次数'));
    expect(column).toBeGreaterThanOrEqual(0);
    await expect(table.locator('tbody tr').first().getByRole('cell').nth(column)).toHaveText('0');
  });
});

test.describe('CDR 汇总下载 — 同一页面连续生成', () => {
  test.describe.configure({ timeout: 90_000 });

  /** 准备两单并打开打包页，只勾选其中一单。 */
  async function openWithOneOfTwoSelected(page: Page) {
    const submitterId = await getUserIdByUsername(E2E_USERS.sales.username);
    const excluded = await seedCdrOrder({ submitterId, cdrCount: 1, key: 'excluded' });
    const kept = await seedCdrOrder({ submitterId, cdrCount: 2, key: 'kept' });
    await login(page, {
      from: '/foreman/cdr',
      username: E2E_USERS.foreman.username,
      password: E2E_PASSWORD,
    });
    const form = page.locator('#cdr-bundle-form');
    const row = (orderNo: string) => form.getByRole('checkbox', { name: `选择工单 ${orderNo}`, exact: true });
    // 同一天可能还有其他用例留下的工单，先全部取消再选。
    const all = form.getByRole('checkbox', { name: '全选 / 全不选' });
    await expect(all).toBeChecked();
    await all.click();
    await expect(form.getByText('已选 0 单 · 共 0 个 CDR 文件')).toBeVisible();
    await row(kept.orderNo).click();

    const expectOnlyKeptSelected = async () => {
      await expect(row(kept.orderNo)).toBeChecked();
      await expect(row(excluded.orderNo)).not.toBeChecked();
      await expect(form.getByText('已选 1 单 · 共 2 个 CDR 文件')).toBeVisible();
    };
    await expectOnlyKeptSelected();
    return { excluded, kept, form, row, expectOnlyKeptSelected };
  }

  async function savedBundles() {
    const actorId = await getUserIdByUsername(E2E_USERS.foreman.username);
    return withDb(async (db) => (await db.query<{ orderIds: string[]; files: number }>(
      `SELECT "orderIds", cardinality("designIds") AS files FROM "DesignBundle"
        WHERE "createdById" = $1 ORDER BY "createdAt"`,
      [actorId],
    )).rows);
  }

  test.afterEach(async () => {
    await withDb((db) => db.query(`DELETE FROM "Order" WHERE id IN ('e2e-cdr-excluded', 'e2e-cdr-kept')`));
  });

  test('取消勾选的工单不会进入第二次生成的下载包，重新勾选后才进入', async ({ page }) => {
    const { excluded, kept, form, row, expectOnlyKeptSelected } = await openWithOneOfTwoSelected(page);
    const submit = form.getByRole('button', { name: '生成下载包', exact: true });
    const onlyKept = { orderIds: [kept.orderId], files: 2 };

    await submit.click();
    await expect(form.getByText('已生成 2 个 CDR 文件的下载包')).toBeVisible();
    await expect.poll(savedBundles).toEqual([onlyKept]);
    await expectOnlyKeptSelected();

    await submit.click();
    await expect.poll(async () => (await savedBundles()).length).toBe(2);
    expect(await savedBundles()).toEqual([onlyKept, onlyKept]);
    await expect(submit).toBeEnabled();
    await expectOnlyKeptSelected();

    await row(excluded.orderNo).click();
    await expect(row(excluded.orderNo)).toBeChecked();
    await expect(form.getByText('已选 2 单 · 共 3 个 CDR 文件')).toBeVisible();
    await submit.click();
    await expect(form.getByText('已生成 3 个 CDR 文件的下载包')).toBeVisible();
    const last = (await savedBundles()).at(-1)!;
    expect({ ...last, orderIds: last.orderIds.toSorted() }).toEqual({ orderIds: [excluded.orderId, kept.orderId], files: 3 });
  });

  test('直接生成的下载包撤销或过期后，创建区不再提供原下载链接', async ({ page }) => {
    const { form } = await openWithOneOfTwoSelected(page);
    const submit = form.getByRole('button', { name: '生成下载包', exact: true });
    const link = form.locator('a[href*="/api/cdr/bundles/"]').first();
    const reloadRecords = () => page.getByRole('button', { name: '刷新候选工单', exact: true }).click();
    // 测试环境没有文件存储，改成已上传的状态后才能撤销。
    const update = (assignment: string) => withDb((db) => db.query(
      `UPDATE "DesignBundle" SET ${assignment} WHERE id = (SELECT id FROM "DesignBundle" WHERE "orderIds" = ARRAY['e2e-cdr-kept'] ORDER BY "createdAt" DESC LIMIT 1) RETURNING id`));
    const row = page.getByRole('region', { name: 'CDR 下载包历史' }).locator('tbody tr').first();

    await submit.click();
    await expect(form.getByText('已生成 2 个 CDR 文件的下载包')).toBeVisible();
    await update(`"zipFileUrl" = 'https://files.example.test/cdr.zip'`);
    await reloadRecords();
    await row.getByRole('button', { name: '撤销下载链接' }).click();
    await page.getByRole('button', { name: '确认撤销链接' }).click();
    await expect(row).toContainText('已撤销');
    await expect(form.getByText('下载包已撤销', { exact: true })).toBeVisible();
    await expect(form.getByText('已生成 2 个 CDR 文件的下载包')).toHaveCount(0);
    await expect(link).toHaveCount(0);

    await submit.click();
    await expect(form.getByText('已生成 2 个 CDR 文件的下载包')).toBeVisible();
    await expect(link).toBeVisible();
    await update(`"expiresAt" = (now() AT TIME ZONE 'UTC') - interval '1 minute'`);
    await reloadRecords();
    await expect(form.getByText('下载包已过期', { exact: true })).toBeVisible();
    await expect(link).toHaveCount(0);
  });

  test('生成失败后原页重试，仍只包含勾选的工单',async ({ page }) => {
    const { excluded, kept, form, row, expectOnlyKeptSelected } = await openWithOneOfTwoSelected(page);
    const submit = form.getByRole('button', { name: '生成下载包', exact: true });
    const setDesignType = (type: 'CDR' | 'IMAGE') => withDb((db) => db.query(
      `UPDATE "OrderItemDesign" SET "fileType" = $1::"DesignFileType" WHERE "orderItemId" = $2`,
      [type, `${kept.orderId}-item`],
    ));

    await setDesignType('IMAGE');
    await submit.click();
    await expect(form.getByRole('alert')).toHaveText('所选工单没有 CDR 设计文件');
    await expectOnlyKeptSelected();
    expect(await savedBundles()).toEqual([]);

    // 失败后每次点击都立即改变勾选。
    await row(excluded.orderNo).click();
    await expect(row(excluded.orderNo)).toBeChecked();
    await row(excluded.orderNo).click();
    await expectOnlyKeptSelected();

    await setDesignType('CDR');
    await submit.click();
    await expect(form.getByText('已生成 2 个 CDR 文件的下载包')).toBeVisible();
    expect(await savedBundles()).toEqual([{ orderIds: [kept.orderId], files: 2 }]);
  });
});

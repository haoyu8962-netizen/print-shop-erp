import { randomUUID } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import { prepareAssignedProduction, prepareScanProduction } from './_assigned-production';
import { E2E_PASSWORD, login, withDb } from './_helpers';

// 同一师傅：21 项已安排未登记的生产、21 笔待结算完工提成、22 道做了一部分的局部烫金工序（各有一条未结算报工）。
const token = `翻页筛选${randomUUID().slice(0, 8)}`;
let workerId = '';

test.describe.serial('师傅端同页多个列表翻页时保留其他列表的筛选与页码', () => {
  test.beforeAll(() => {
    test.setTimeout(300_000);
    workerId = prepareScanProduction<string>(`
      const worker = await facts.newWorker('翻页验收师傅');
      const style = [{ foilColors: ['亚金'], quantity: 1000, mode: 'SINGLE_STYLE', unitsPerPackage: 1 }];
      for (let index = 0; index < 22; index += 1) {
        const order = await facts.releasedScanOrder(style);
        await db.order.update({ where: { id: order.orderId }, data: { customName: '${token}' } });
        await facts.report(order.operations.foiling[0].id, worker, 100, 100);
      }
      return worker.id;`);
    prepareAssignedProduction<number>(`
      const worker = { id: '${workerId}', role: 'WORKER' };
      for (let index = 0; index < 21; index += 1) {
        const pending = await facts.releasedOrder([worker], '2026-12-02');
        await db.order.update({ where: { id: pending.orderId }, data: { customName: '${token}' } });
      }
      return 21;`);
    prepareAssignedProduction<number>(`
      const worker = { id: '${workerId}', role: 'WORKER' };
      for (let index = 0; index < 21; index += 1) {
        const done = await facts.releasedOrder([worker], '2026-12-02');
        await facts.register(done.jobs[0].id, 'BACKFILL', '2026-12-02');
      }
      return 21;`);
  });

  async function signIn(page: Page, from: string) {
    await withDb(db => db.query(`UPDATE "User" SET password = (SELECT password FROM "User" WHERE username = 'e2e-worker-hand') WHERE id = $1`, [workerId]));
    await login(page, { username: workerId, password: E2E_PASSWORD, from });
  }

  test('生产工序页：生产列表翻页保留下方任务范围，切换范围和下方翻页保留生产页码', async ({ page }) => {
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    await signIn(page, `/worker/tasks?${new URLSearchParams({ q: token, view: 'progress' })}`);
    const production = page.getByRole('region', { name: '已安排的生产' });
    const scope = page.getByRole('navigation', { name: '任务范围' });
    await expect(production.getByText('共 21 条 · 每页 20 条 · 第 1 / 2 页')).toBeVisible();
    await production.getByRole('link', { name: '下一页' }).click();
    await expect(production.getByText('第 2 / 2 页')).toBeVisible();
    await expect(scope.getByRole('link', { name: '共享进度' })).toHaveAttribute('aria-current', 'page');

    await scope.getByRole('link', { name: '本岗位待做' }).click();
    await expect(scope.getByRole('link', { name: '本岗位待做' })).toHaveAttribute('aria-current', 'page');
    await expect(production.getByText('第 2 / 2 页')).toBeVisible();

    await expect(page.getByText('共 22 条 · 每页 20 条 · 第 1 / 2 页')).toBeVisible();
    await page.getByText('共 22 条 · 每页 20 条 · 第 1 / 2 页').locator('..').getByRole('link', { name: '下一页' }).click();
    await expect(page.getByText('共 22 条 · 每页 20 条 · 第 2 / 2 页')).toBeVisible();
    await expect(production.getByText('第 2 / 2 页')).toBeVisible();
    await expect(scope.getByRole('link', { name: '本岗位待做' })).toHaveAttribute('aria-current', 'page');
    await expect(page.getByRole('textbox', { name: '搜索工单或款式' })).toHaveValue(token);
    expect(errors).toEqual([]);
  });

  test('我的工资：完工提成和未结算报工翻页保留发放状态与另一列表页码，切换状态保留两张列表页码', async ({ page }) => {
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    await signIn(page, '/worker/salary?status=unpaid');
    const status = page.getByRole('navigation', { name: '发放状态' });
    const wages = page.getByRole('heading', { name: '完工提成 · 待结算' }).locator('xpath=..');
    const reports = page.getByRole('region', { name: /未结算报工/ });
    await expect(status.getByRole('link', { name: '待发放' })).toHaveAttribute('aria-current', 'page');

    await wages.getByRole('link', { name: '下一页' }).click();
    await expect(wages.getByText(/第 2 \/ \d+ 页/)).toBeVisible();
    await expect(status.getByRole('link', { name: '待发放' })).toHaveAttribute('aria-current', 'page');

    await reports.getByRole('link', { name: '下一页' }).click();
    await expect(reports.getByText(/第 2 \/ \d+ 页/)).toBeVisible();
    await expect(wages.getByText(/第 2 \/ \d+ 页/)).toBeVisible();
    await expect(status.getByRole('link', { name: '待发放' })).toHaveAttribute('aria-current', 'page');

    await status.getByRole('link', { name: '已发放' }).click();
    await expect(status.getByRole('link', { name: '已发放' })).toHaveAttribute('aria-current', 'page');
    await expect(wages.getByText(/第 2 \/ \d+ 页/)).toBeVisible();
    await expect(reports.getByText(/第 2 \/ \d+ 页/)).toBeVisible();
    expect(errors).toEqual([]);
  });
});

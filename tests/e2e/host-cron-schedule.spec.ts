import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { expect, test } from '@playwright/test';
import {
  ADMIN_PASSWORD,
  ADMIN_USERNAME,
  expectNoNextErrorOverlay,
  login,
} from './_helpers';

test('运维页的主机定时任务与部署计划逐项一致，数据库旧计划另列', async ({ page }) => {
  const crontab = await readFile(resolve('deploy/crontab.example'), 'utf8');
  const deployed = Array.from(
    crontab.matchAll(/^(\S+ \S+ \S+ \S+ \S+) (\/usr\/local\/sbin\/print-shop-erp-cron [a-z-]+)$/gm),
    (match) => `${match[1]} ${match[2]}`,
  ).sort();
  expect(deployed).toHaveLength(7);

  await login(page, {
    username: ADMIN_USERNAME,
    password: ADMIN_PASSWORD,
    from: '/owner/pigsty',
  });
  const hostTable = page.getByRole('region', { name: '主机定时任务', exact: true });
  await expect(hostTable).toBeVisible();
  const listed = await hostTable.locator('tbody tr').evaluateAll((rows) =>
    rows.map((row) => {
      const cells = Array.from(row.querySelectorAll('td'), (cell) => cell.textContent?.trim() ?? '');
      return `${cells[2]} ${cells[3]}`;
    }),
  );
  expect(listed.sort()).toEqual(deployed);

  const history = page.getByRole('region', { name: '数据库旧调度记录' });
  for (const [job, status] of [
    ['erp-hourly-payroll', '功能已删除'],
    ['erp-cs-settle', '功能已删除'],
    ['erp-cs-period-ending', '功能已删除'],
    ['erp-daily-salary', '改由主机执行'],
  ] as const) {
    await expect(history.getByRole('row', { name: new RegExp(job) })).toContainText(status);
  }
  await expect(history).not.toContainText('print-shop-erp-cron');
  await expectNoNextErrorOverlay(page);
});

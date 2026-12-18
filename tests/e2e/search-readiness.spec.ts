import { expect, test } from '@playwright/test';
import {
  ADMIN_PASSWORD,
  ADMIN_USERNAME,
  expectNoNextErrorOverlay,
  login,
  withDb,
} from './_helpers';

test('运维页的搜索预检列出没有自动生成的拼音列', async ({ page }) => {
  const missing = await withDb(async (db) => {
    const { rows } = await db.query<{ columns: string[] }>(
      `SELECT missing_pinyin_columns AS columns FROM app_ops.search_index_readiness
        WHERE surface_key = 'material-search-v1'`,
    );
    return rows[0]!.columns;
  });

  await login(page, {
    username: ADMIN_USERNAME,
    password: ADMIN_PASSWORD,
    from: '/owner/pigsty',
  });
  const material = page
    .getByRole('region', { name: '搜索索引预检' })
    .getByRole('row', { name: /\/foreman\/materials/ });
  await expect(material).toContainText(
    `拼音列：${missing.length > 0 ? missing.join(', ') : '无'}`,
  );
  await expect(material).toContainText(missing.length > 0 ? '阻塞' : '就绪');
  await expectNoNextErrorOverlay(page);
});

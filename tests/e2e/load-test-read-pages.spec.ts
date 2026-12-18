import { expect, test } from '@playwright/test';
import { rolePaths } from '../../scripts/lib/load-test-read.mjs';
import { E2E_PASSWORD, E2E_USERS, login } from './_helpers';

const accounts = [
  E2E_USERS.owner, E2E_USERS.sales,
  E2E_USERS.workerHandPress, E2E_USERS.workerWindmill, E2E_USERS.workerPacker,
];

for (const { username, role } of accounts) {
  test(`读取压测的默认页面对 ${username} 可以直接打开`, async ({ page }) => {
    // 开发服务首次编译登录页、首页和列表页较慢。
    test.setTimeout(120_000);
    await login(page, { username, password: E2E_PASSWORD });
    for (const path of rolePaths(role)) {
      // 与压测脚本相同：不跟随跳转，只认本页的 200。
      const response = await page.request.get(path, { maxRedirects: 0 });
      expect(response.status(), `${role} ${path}`).toBe(200);
      expect(response.headers()['content-type'], path).toContain('text/html');
    }
  });
}

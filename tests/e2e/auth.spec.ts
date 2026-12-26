import { test, expect } from '@playwright/test';
import { login, ADMIN_USERNAME, ADMIN_PASSWORD, E2E_PASSWORD, E2E_USERS, expectNoNextErrorOverlay, withDb } from './_helpers';
import { isolateE2eLoginClient } from './_login-client';

test.describe('登录闸口', () => {
  test('未登录访问受保护页面 → 重定向到 /login', async ({ page }) => {
    await page.goto('/orders');
    await expect(page).toHaveURL(/\/login(\?|$)/);
  });

  test('seeded admin 能登录并落到首页', async ({ page }) => {
    await login(page);
    // Phase C（2026-05-06）/ 是按角色路由分发器，admin (ADMIN) 落到
    // /owner 而不是 /。允许任何 admin shell 路径（owner / orders /
    // foreman），登录成功后 URL 必须不是 /login。
    await expect(page).toHaveURL(/\/(owner|orders|foreman|sales)/);
    // 不写死 displayName 文案（seed 里是&ldquo;管理员&rdquo;，业主可能改）；
    // 用 AdminHeader 的 UserMenu trigger（aria-label 以&ldquo;用户菜单&rdquo;开头）
    // 作为已登录信号——每个 admin 页面都有。
    await expect(
      page.locator('button[aria-label^="用户菜单"]'),
    ).toBeVisible();
    await expectNoNextErrorOverlay(page);
  });

  test('错误密码保留用户名，修改密码后可直接重试登录', async ({ page }) => {
    await page.goto('/login');
    const form = page.locator('main form');
    const username = form.getByLabel('用户名', { exact: true });
    const password = form.getByLabel('密码', { exact: true });
    const submit = form.getByRole('button');
    const error = form.getByRole('alert');
    await username.fill(ADMIN_USERNAME);
    await password.fill('wrong-password');
    await expect(submit).toHaveAccessibleName('登录');
    await submit.click();
    await expect(error).toBeVisible();
    await expect(error).toHaveText('用户名或密码错误');
    await expect(page).toHaveURL(/\/login/);
    await expect(username).toHaveValue(ADMIN_USERNAME);
    await expect(password).toHaveValue('');
    await expect(password).toBeFocused();

    const retry = Promise.withResolvers<void>();
    await page.route('**/login', async (route) => {
      await retry.promise;
      await route.continue();
    }, { times: 1 });
    try {
      await password.fill(ADMIN_PASSWORD);
      await password.press('Enter');
      await expect(form).toHaveAttribute('aria-busy', 'true');
      await expect(submit).toHaveAccessibleName('正在登录…');
      await expect(submit).toBeDisabled();
      await expect(username).toBeDisabled();
      await expect(password).toBeDisabled();
      await expect(error).toHaveCount(0);
    } finally {
      retry.resolve();
    }
    await expect(page).toHaveURL(/\/(owner|orders|foreman|sales)/);
    await expectNoNextErrorOverlay(page);
  });

  test('主题按钮在脚本未就绪时禁用，就绪后首次点击可切换', async ({ page }) => {
    await login(page, { from: '/owner/agent-bills' });
    await page.setViewportSize({ width: 320, height: 900 });
    let releaseScripts!: () => void;
    const scriptsReady = new Promise<void>((resolve) => { releaseScripts = resolve; });
    await page.route('**/*', async (route) => {
      if (route.request().resourceType() === 'script') await scriptsReady;
      await route.continue();
    });
    try {
      // Real full navigation: HTML paints while JavaScript is still in flight.
      await page.goto('/owner/agent-bills', { waitUntil: 'commit' });
      const trigger = page.getByRole('button', { name: '切换界面主题', exact: true });
      await expect(trigger).toBeVisible();
      await expect(trigger).toBeDisabled();
      releaseScripts();
      await expect(trigger).toBeEnabled();
      await trigger.click();
      await page.getByRole('menuitemradio', { name: '暗色', exact: true }).click();
      await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
      await trigger.click();
      await page.keyboard.press('Escape');
      await expect(page.getByRole('menu')).toHaveCount(0);
      await expect(trigger).toBeFocused();
      await expectNoNextErrorOverlay(page);
    } finally {
      releaseScripts();
      await page.unrouteAll({ behavior: 'wait' });
    }
  });
});


for (const role of ['owner', 'sales'] as const) {
  test(`${role} 未登录时打开通知里的工单链接，登录后进入该工单详情`, async ({ page }) => {
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    const orderNo = `GD-LINK-${role}-${Date.now()}`;
    const orderId = `e2e-order-link-${role}-${Date.now()}`;
    await withDb((db) => db.query(
      `INSERT INTO "Order" (id, "orderNo", "submitterId", "submitterRole", "createdById", "settlementType", "customName", status, "updatedAt")
       SELECT $1, $2, u.id, 'SALES', u.id, 'EXTERNAL_SALES', '通知链接工单', 'DRAFT', now() AT TIME ZONE 'UTC'
       FROM "User" u WHERE u.username = $3`,
      [orderId, orderNo, E2E_USERS.sales.username],
    ));
    const signIn = async (path: string) => {
      await page.context().clearCookies();
      await isolateE2eLoginClient(page);
      await page.goto(path);
      await expect(page).toHaveURL(/\/login\?/);
      await expect(page.locator('input[name="from"]')).toHaveValue(`/orders?wo=${encodeURIComponent(orderNo)}`);
      await page.locator('#username').fill(E2E_USERS[role].username);
      await page.locator('#password').fill(E2E_PASSWORD);
      await page.getByRole('button', { name: '登录', exact: true }).click();
      await expect(page).toHaveURL(`/orders/${orderId}`);
    };
    // 现行通知地址，以及已经发出的旧片段地址。
    await signIn(`/orders?wo=${encodeURIComponent(orderNo)}`);
    await signIn(`/orders#wo=${encodeURIComponent(orderNo)}`);
    await page.goto('/orders?wo=GD-NOT-EXISTS');
    await expect(page.getByText('无法打开工单 GD-NOT-EXISTS', { exact: true })).toBeVisible();
    expect(errors).toEqual([]);
  });
}

test('返回地址含未编码的中文时，登录后照常回到该页面', async ({ page }) => {
  await isolateE2eLoginClient(page);
  const response = page.waitForResponse((candidate) => candidate.request().method() === 'POST' && new URL(candidate.url()).pathname === '/login');
  await page.goto('/login?from=/orders?q=张三');
  await page.locator('#username').fill(E2E_USERS.sales.username);
  await page.locator('#password').fill(E2E_PASSWORD);
  await page.getByRole('button', { name: '登录', exact: true }).click();
  expect((await response).status()).toBeLessThan(400);
  await expect(page).toHaveURL((url) => url.pathname === '/orders' && url.searchParams.get('q') === '张三');
  await expectNoNextErrorOverlay(page);
});

test('水合前输入的用户名在失败提交后仍保留，修正密码可登录', async ({ page }) => {
  let releaseScripts!: () => void;
  const scriptsReady = new Promise<void>((resolve) => { releaseScripts = resolve; });
  await page.route('**/*', async (route) => {
    if (route.request().resourceType() === 'script') await scriptsReady;
    await route.continue();
  });
  try {
    await page.goto('/login', { waitUntil: 'commit' });
    await page.locator('#username').fill(ADMIN_USERNAME);
    await page.locator('#password').fill('wrong-password');
    releaseScripts();
    await page.waitForLoadState('networkidle');
    await page.getByRole('button', { name: '登录', exact: true }).click();
    const error = page.getByRole('main').getByRole('alert');
    await expect(error).toBeVisible();
    await expect(error).toHaveText('用户名或密码错误');
    await expect(page.locator('#username')).toHaveValue(ADMIN_USERNAME);
    await page.locator('#password').fill(ADMIN_PASSWORD);
    await page.locator('#password').press('Enter');
    await expect(page).toHaveURL(/\/(owner|orders|foreman|sales)/);
    await expectNoNextErrorOverlay(page);
  } finally {
    releaseScripts();
    await page.unrouteAll({ behavior: 'wait' });
  }
});

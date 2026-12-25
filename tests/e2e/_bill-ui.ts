import { expect, type Page } from '@playwright/test';

// 适用于同步后仍有应收款的空草稿。零元账单确认后会直接结清。
export async function confirmEmptyBillAfterSync(
  page: Page,
  expected: { orders: number; total: string },
) {
  const confirm = page.getByRole('button', { name: '确认账单', exact: true });
  const receive = page.getByRole('button', { name: '标记已收', exact: true });
  const total = (label: string) => page.getByText(label, { exact: true })
    .locator('..').getByText(expected.total, { exact: true });

  await confirm.click();
  await expect(page.getByText(`账单内容已更新，当前整单金额 ${expected.total}，请核对后再次确认`, { exact: true })).toBeVisible();
  await expect(receive).toHaveCount(0);
  await expect(page.getByRole('region', { name: '账单明细', exact: true })
    .getByText(`${expected.orders} 单`, { exact: true })).toBeVisible();
  await expect(total('整单金额（未定稿）')).toBeVisible();

  await confirm.click();
  await expect(receive).toBeVisible();
  await expect(confirm).toHaveCount(0);
  await expect(total('整单金额')).toBeVisible();
}

export async function selectBillTheme(page: Page, theme: 'light' | 'dark') {
  await page.emulateMedia({ colorScheme: theme, reducedMotion: 'reduce' });
  await page.getByRole('button', { name: '切换界面主题', exact: true }).click();
  await page.getByRole('menuitemradio', { name: theme === 'dark' ? '暗色' : '浅色', exact: true }).click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
  await page.keyboard.press('Escape');
  await expect(page.getByRole('menu')).toHaveCount(0);
  await waitForBillPaint(page);
}

export async function waitForBillPaint(page: Page) {
  // Like the shared visual gates, wait for real theme transitions to finish
  // before axe samples foreground and background colors.
  for (let paint = 0; paint < 3; paint += 1) {
    await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
    await expect.poll(() => page.evaluate(() => document.getAnimations()
      .filter((animation) => animation.playState === 'running' || animation.pending).length)).toBe(0);
  }
}

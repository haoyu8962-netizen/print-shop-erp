import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';

/** 在手机与桌面宽度、明暗主题下核对指定区域没有横向溢出和无障碍问题，并保存截图。 */
export async function expectReadableAcrossThemes(page: Page, selector: string, name: string): Promise<void> {
  for (const [width, height, colorScheme] of [[375, 667, 'light'], [375, 667, 'dark'], [1280, 800, 'dark'], [1280, 800, 'light']] as const) {
    await page.setViewportSize({ width, height });
    await page.emulateMedia({ colorScheme, reducedMotion: 'reduce' });
    await page.evaluate(theme => {
      localStorage.setItem('erp-theme', theme);
      document.documentElement.classList.toggle('dark', theme === 'dark');
      document.documentElement.dataset.theme = theme;
      document.documentElement.style.colorScheme = theme;
    }, colorScheme);
    await expect.poll(() => page.evaluate(() => document.getAnimations().filter(animation => animation.playState === 'running' || animation.pending).length)).toBe(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), `${name} ${width} ${colorScheme}`).toBeLessThanOrEqual(1);
    expect((await new AxeBuilder({ page }).include(selector).withTags(['wcag2a', 'wcag2aa']).analyze()).violations).toEqual([]);
    await page.locator(selector).screenshot({ path: test.info().outputPath(`${name}-${width}-${colorScheme}.png`) });
  }
}

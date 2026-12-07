import { afterEach, expect, it, vi } from 'vitest';
import { isMobileViewport } from '../use-mobile';

afterEach(() => { vi.unstubAllGlobals(); });

// 事件处理里读断点；非浏览器环境（SSR、node 测试）误调用时按桌面处理，不抛错。
it('returns false without a window', () => {
  expect(typeof window).toBe('undefined');
  expect(isMobileViewport()).toBe(false);
});

it('reads the breakpoint from the current window width', () => {
  vi.stubGlobal('window', { innerWidth: 375 });
  expect(isMobileViewport()).toBe(true);
  vi.stubGlobal('window', { innerWidth: 1280 });
  expect(isMobileViewport()).toBe(false);
});

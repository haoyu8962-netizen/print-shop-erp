import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';

let emptyCache: string;
beforeEach(() => { emptyCache = mkdtempSync(join(tmpdir(), 'pdf-check-')); });
afterEach(() => { rmSync(emptyCache, { recursive: true, force: true }); });

it('缺少 PDF 使用的 Chrome 时检查失败，并给出安装与指定路径的办法', () => {
  const result = spawnSync(process.execPath, ['--import', 'tsx', 'scripts/pdf-check.ts'], {
    encoding: 'utf8', timeout: 50_000,
    // 指向空缓存且不指定浏览器，等同只装了 Playwright 的新机器；空值不会被 .env 覆盖。
    env: { ...process.env, PUPPETEER_CACHE_DIR: emptyCache, PUPPETEER_EXECUTABLE_PATH: '' },
  });
  expect(result.status).toBe(1);
  expect(result.stderr).toContain('PdfBrowserUnavailableError');
  expect(result.stderr).toContain('pnpm exec puppeteer browsers install chrome');
  expect(result.stderr).toContain('PUPPETEER_EXECUTABLE_PATH');
}, 60_000);

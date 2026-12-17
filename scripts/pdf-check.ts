import { loadEnvConfig } from '@next/env';
loadEnvConfig(process.cwd(), process.env.NODE_ENV !== 'production');

const RECOVERY: Record<string, string> = {
  PdfBrowserUnavailableError:
    '生成 PDF 的 Chrome 无法启动。本机运行 pnpm exec puppeteer browsers install chrome，或把 PUPPETEER_EXECUTABLE_PATH 设为已安装的 Chrome / Chromium 可执行文件；Playwright 的浏览器不会自动用于 PDF。',
  PdfArtifactStorageError:
    'PDF 文件目录无法读写。把 PDF_ARTIFACT_DIR 设为当前账号可写的绝对路径；开发环境可以留空，使用系统临时目录。使用 OSS 存储时检查 OSS 配置。',
};

void import('../lib/pdf/preflight').then(async ({ checkPdfRuntime }) => {
  console.info('[pdf-check] passed', await checkPdfRuntime({ strictProbeCleanup: true }));
}).catch((error: unknown) => {
  const name = error instanceof Error ? error.name : 'UnknownError';
  console.error('[pdf-check] failed:', name);
  if (RECOVERY[name]) console.error(`[pdf-check] ${RECOVERY[name]}`);
  process.exitCode = 1;
});

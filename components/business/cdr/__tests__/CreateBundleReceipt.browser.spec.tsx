import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
import type { CdrHistoryRow } from '@/lib/cdr/history';
import { CreateBundleReceipt, type RecentBundleSnapshot } from '../CreateBundleReceipt';

const now = '2026-10-02T00:00:00.000Z';
const queued = { status: 'queued', bundleId: 'b', jobId: 'j', fileCount: 3 } as const;
const success = { status: 'success', bundleId: 'b', downloadUrl: 'https://example.test/submitted', relativePath: '/submitted', expiresAt: '2026-10-03T00:00:00.000Z', fileCount: 3, isMock: false } as const;
const ready: CdrHistoryRow = { id: 'b', status: 'READY', isMock: false, downloadUrl: 'https://example.test/current', expiresAt: success.expiresAt, revokedAt: null,
  createdAt: now, createdByName: '管理员', orderCount: 1, fileCount: 3, downloadCount: 0, failureMessage: null };
const pending: CdrHistoryRow = { ...ready, status: 'PENDING', downloadUrl: '' };
const revoked: CdrHistoryRow = { ...ready, downloadUrl: '', revokedAt: now };
const expired: CdrHistoryRow = { ...ready, downloadUrl: '', expiresAt: now };
const failed: CdrHistoryRow = { ...pending, status: 'FAILED', failureMessage: '请核对附件。' };

let root: Root;
let host: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  try {
    await act(async () => root.unmount());
  } finally {
    host.remove();
    vi.unstubAllGlobals();
  }
});

async function show(result: typeof queued | typeof success, snapshot: RecentBundleSnapshot) {
  const recentBundles = Promise.resolve(snapshot);
  await act(async () => root.render(<CreateBundleReceipt result={result} recentBundles={recentBundles} />));
  return {
    title: host.querySelector('[data-slot="long-task-receipt"] h2')?.textContent,
    status: host.querySelector('[data-slot="long-task-receipt"]')?.getAttribute('data-status'),
    link: host.querySelector('a')?.getAttribute('href') ?? null,
    refresh: [...host.querySelectorAll('button')].some((button) => button.textContent === '刷新进度'),
  };
}
const others = (row?: CdrHistoryRow): RecentBundleSnapshot => ({ now, bundles: [{ ...failed, id: 'other' }, ...(row ? [row] : [])] });

it.each([
  ['仍在生成', pending, { title: '已受理：正在生成 3 个 CDR 文件', status: 'accepted', link: null, refresh: true }],
  ['生成完成', ready, { title: '已生成 3 个 CDR 文件的下载包', status: 'ready', link: ready.downloadUrl, refresh: false }],
  ['生成失败', failed, { title: '下载包生成失败', status: 'failed', link: null, refresh: false }],
  ['已撤销', revoked, { title: '下载包已撤销', status: 'expired', link: null, refresh: false }],
  ['已过期', expired, { title: '下载包已过期', status: 'expired', link: null, refresh: false }],
] as const)('排队的下载包%s时，按对应记录更新状态和下载链接', async (_name, row, expected) => {
  expect((await show(queued, others())).status).toBe('accepted');
  expect(await show(queued, others(row))).toEqual(expected);
});

it.each([['已撤销', revoked, '下载包已撤销'], ['已过期', expired, '下载包已过期']] as const)('直接生成的下载包%s后移除提交时的链接', async (_name, row, title) => {
  expect(await show(success, others())).toMatchObject({ status: 'ready', link: success.downloadUrl });
  expect(await show(success, others(row))).toMatchObject({ title, link: null });
});

it('记录读取失败时保留提交时的结果', async () => {
  expect(await show(queued, null)).toMatchObject({ status: 'accepted', refresh: true });
  expect(await show(success, null)).toMatchObject({ status: 'ready', link: success.downloadUrl });
});

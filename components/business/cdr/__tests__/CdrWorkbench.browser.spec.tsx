import { flushSync } from 'react-dom';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { page } from 'vitest/browser';
import type { CdrHistoryRow } from '@/lib/cdr/history';
import type { CdrWorkbenchOrder } from '@/lib/cdr/workbench-model';
import '@/app/globals.css';

const m = vi.hoisted(() => ({ create: vi.fn(), progress: vi.fn(), refresh: vi.fn(), router: { refresh: vi.fn() } }));
vi.mock('@/actions/cdr-workbench', () => ({ createWorkbenchBundleAction: m.create, getWorkbenchBundleProgressAction: m.progress }));
vi.mock('next/navigation', () => ({ useRouter: () => m.router }));
vi.mock('@/components/business/cdr/RevokeBundleForm', () => ({ RevokeBundleForm: () => null }));
import { CdrWorkbench } from '../CdrWorkbench';
const NOW = '2026-10-02T00:00:00Z';
const old: CdrHistoryRow = { id: 'old', status: 'FAILED', isMock: false, downloadUrl: '', expiresAt: '2026-10-04T00:00:00Z', revokedAt: null, createdAt: '2026-10-01T00:00:00Z', createdByName: '管理员', orderCount: 1, fileCount: 2, downloadCount: 0, failureMessage: '打包失败' };
const pendingRow = { ...old, id: 'new', status: 'PENDING', failureMessage: null };
let host: HTMLDivElement; let root: Root;
let download: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  vi.resetAllMocks();
  // Freeze expiry comparisons before mounting; keep browser timers running normally.
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(NOW));
  host = document.createElement('div'); document.body.append(host); root = createRoot(host);
  download = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
  m.create.mockResolvedValue({ status: 'queued', bundleId: 'new' });
  flushSync(() => root.render(<CdrWorkbench scope="pending" orders={[]} bundles={[old]} mock={false} now={NOW} />));
});
afterEach(() => { flushSync(() => root.unmount()); host.remove(); download.mockRestore(); vi.useRealTimers(); });
async function regenerate() {
  await page.getByText(/^下载记录（最近 1 条）/).click();
  await page.getByRole('button', { name: '按原工单重新生成', exact: true }).click();
}
it('tracks a history regeneration and automatically downloads its ready result once', async () => {
  m.progress.mockResolvedValue({ ...pendingRow, status: 'READY', downloadUrl: '/api/cdr/bundles/test-token' });
  await regenerate();
  await expect.poll(() => m.progress.mock.calls.length).toBe(1);
  expect(m.progress).toHaveBeenCalledWith('new');
  expect((m.create.mock.calls[0][1] as FormData).get('bundleId')).toBe('old');
  await expect.element(page.getByText('下载包已就绪', { exact: true })).toBeVisible();
  await expect.poll(() => download.mock.calls.length).toBe(1);
  expect(m.router.refresh).toHaveBeenCalledOnce();
});
it('clears an old warning when manual retry successfully reads a pending bundle', async () => {
  m.progress.mockRejectedValueOnce(new Error('offline')).mockResolvedValue(pendingRow);
  await regenerate();
  await expect.element(page.getByText('进度读取失败，请刷新进度重试')).toBeVisible();
  await page.getByRole('button', { name: '刷新进度', exact: true }).click();
  await expect.poll(() => m.progress.mock.calls.length).toBe(2);
  await expect.element(page.getByText('进度读取失败，请刷新进度重试')).not.toBeInTheDocument();
  await expect.element(page.getByText('正在生成下载包', { exact: true })).toBeVisible();
  expect(download).not.toHaveBeenCalled();
});
it('上一轮打包时点过查看工单，下一轮打包不再弹出离开确认', async () => {
  const order: CdrWorkbenchOrder = {
    id: 'order-1', orderNo: 'WO-1', name: '福字款', salesId: 'sales-1', salesLabel: '张三', submittedAt: NOW,
    status: 'CONFIRMED', fileCount: 1, version: 'v1', issue: null, packageState: 'new',
  };
  flushSync(() => root.render(<CdrWorkbench scope="pending" orders={[order]} bundles={[]} mock={false} now={NOW} />));
  const rounds: Array<() => void> = [];
  m.create.mockImplementation(() => new Promise((resolve) => {
    rounds.push(() => resolve({ status: 'error', message: '工单已变化，请刷新后重试' }));
  }));
  const downloadPage = page.getByRole('button', { name: '一键下载本页' });
  const leaveDialog = page.getByRole('alertdialog');

  await downloadPage.click();
  await expect.poll(() => rounds.length).toBe(1);
  await page.getByText('工单明细').click();
  await page.getByText('查看工单', { exact: true }).click();
  await expect.element(leaveDialog).toBeVisible();
  rounds[0]!();
  await expect.element(page.getByText('工单已变化，请刷新后重试')).toBeVisible();
  await expect.element(leaveDialog).not.toBeInTheDocument();

  await downloadPage.click();
  await expect.poll(() => rounds.length).toBe(2);
  await expect.poll(() => host.querySelector('form')?.getAttribute('aria-busy')).toBe('true');
  expect(document.querySelector('[role="alertdialog"]')).toBeNull();
  rounds[1]!();
  await expect.element(downloadPage).toBeEnabled();
  expect(document.querySelector('[role="alertdialog"]')).toBeNull();
});
it('replaces a prior progress warning when a new history submission is accepted', async () => {
  m.progress.mockRejectedValueOnce(new Error('offline')).mockResolvedValue({ ...pendingRow, id: 'newer' });
  await regenerate();
  await expect.element(page.getByText('进度读取失败，请刷新进度重试')).toBeVisible();
  m.create.mockResolvedValue({ status: 'queued', bundleId: 'newer' });
  await page.getByRole('button', { name: '按原工单重新生成', exact: true }).click();
  await expect.poll(() => m.progress.mock.calls.length).toBe(2);
  expect(m.progress).toHaveBeenLastCalledWith('newer');
  await expect.element(page.getByText('进度读取失败，请刷新进度重试')).not.toBeInTheDocument();
});

it('expires an open history row without a route refresh and offers regeneration', async () => {
  const now = new Date().toISOString();
  const ready = { ...old, status: 'READY', failureMessage: null, downloadUrl: '/api/cdr/bundles/history-token', expiresAt: new Date(Date.now() + 60_000).toISOString() };
  flushSync(() => root.render(<CdrWorkbench scope="pending" orders={[]} bundles={[ready]} mock={false} now={now} />));
  await page.getByText(/^下载记录（最近 1 条）/).click();
  await expect.element(page.getByRole('button', { name: '下载 ZIP', exact: true })).toBeVisible();
  await expect.element(page.getByRole('button', { name: '复制分享链接', exact: true })).toBeVisible();
  vi.setSystemTime(new Date(ready.expiresAt));
  window.dispatchEvent(new Event('focus'));
  await expect.element(page.getByRole('button', { name: '按原工单重新生成', exact: true })).toBeVisible();
  await expect.element(page.getByRole('button', { name: '下载 ZIP', exact: true })).not.toBeInTheDocument();
  await expect.element(page.getByRole('button', { name: '复制分享链接', exact: true })).not.toBeInTheDocument();
  expect(m.router.refresh).not.toHaveBeenCalled();
});
it('removes the active receipt download when its newly generated package expires', async () => {
  m.progress.mockResolvedValue({ ...pendingRow, status: 'READY', downloadUrl: '/api/cdr/bundles/new-token', expiresAt: new Date(Date.now() + 60_000).toISOString() });
  await regenerate();
  await expect.element(page.getByText('下载包已就绪', { exact: true })).toBeVisible();
  await expect.element(page.getByRole('button', { name: '下载 ZIP', exact: true })).toBeVisible();
  vi.setSystemTime(new Date('2026-10-02T00:01:00Z'));
  window.dispatchEvent(new Event('focus'));
  await expect.element(page.getByRole('button', { name: '下载 ZIP', exact: true })).not.toBeInTheDocument();
  await expect.element(page.getByText('打包记录已生成', { exact: true })).toBeVisible();
  expect(download).toHaveBeenCalledOnce();
});

it('schedules the next expiry once instead of polling the entire list every second', async () => {
  const schedule = vi.spyOn(globalThis, 'setTimeout');
  const interval = vi.spyOn(globalThis, 'setInterval');
  const ready = { ...old, status: 'READY', downloadUrl: '/api/cdr/bundles/expiry', expiresAt: '2026-10-02T00:01:00Z' };
  flushSync(() => root.render(<CdrWorkbench scope="pending" orders={[]} bundles={[ready]} mock={false} now={new Date().toISOString()} />));
  expect(schedule.mock.calls.some(([, delay]) => delay === 60_000)).toBe(true);
  expect(interval.mock.calls.some(([, delay]) => delay === 1_000)).toBe(false);
  const callback = schedule.mock.calls.find(([, delay]) => delay === 60_000)![0] as () => void;
  vi.setSystemTime(new Date(ready.expiresAt));
  flushSync(callback);
  await page.getByText(/^下载记录（最近 1 条）/).click();
  await expect.element(page.getByRole('button', { name: '按原工单重新生成', exact: true })).toBeVisible();
  schedule.mockRestore(); interval.mockRestore();
});

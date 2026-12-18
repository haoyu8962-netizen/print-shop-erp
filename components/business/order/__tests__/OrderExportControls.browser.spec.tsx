import { flushSync } from 'react-dom';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { OrderExportStatus } from '@/generated/prisma/enums';
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock('@/actions/order-export', () => ({ requestOrderExportAction: vi.fn() }));
import { OrderExportControls } from '../OrderExportControls';

let root: Root;
let host: HTMLDivElement;
beforeEach(() => { host = document.createElement('div'); document.body.append(host); root = createRoot(host); });
afterEach(() => { flushSync(() => root.unmount()); host.remove(); });

function show(files: Record<string, OrderExportStatus>) {
  flushSync(() => root.render(<OrderExportControls params={{}} filteredTotal={1} hasFilters={false} filteredRequestKey="filtered" allRequestKey="all"
    recent={Object.entries(files).map(([name, status]) => ({
      id: name, status, scope: 'all', fileName: `${name}.xlsx`, matchedOrderCount: 1, byteSize: '100', expiresAt: '2026-10-05T00:00:00Z', completedAt: null, createdAt: '2026-10-02T00:00:00Z',
    }))} />));
}
const announced = () => expect.poll(() => host.querySelector('[role="status"][aria-live="polite"]')?.textContent);

it.each([
  ['FAILED', '导出“新.xlsx”失败，请重新导出。'],
  ['READY', '导出“新.xlsx”已生成，可以下载。'],
  ['EXPIRED', '导出“新.xlsx”已过期，请重新导出。'],
] as const)('已有可下载的旧文件时，新任务变为 %s 只说明新任务的结果', async (status, message) => {
  show({ 新: 'PENDING', 旧: 'READY' });
  await announced().toBe('');
  show({ 新: status, 旧: 'READY' });
  await announced().toBe(message);
});

it('多份同时结束时逐份说明；仅旧文件过期或新任务开始时不改动提示', async () => {
  show({ 甲: 'PENDING', 乙: 'PENDING', 丙: 'PENDING', 旧: 'READY' });
  show({ 甲: 'READY', 乙: 'FAILED', 丙: 'PENDING', 旧: 'READY' });
  const both = '导出“甲.xlsx”已生成，可以下载。导出“乙.xlsx”失败，请重新导出。';
  await announced().toBe(both);
  show({ 丁: 'PENDING', 甲: 'READY', 乙: 'FAILED', 丙: 'PENDING', 旧: 'EXPIRED' });
  await announced().toBe(both);
  show({ 丁: 'READY', 甲: 'READY', 乙: 'FAILED', 丙: 'PENDING', 旧: 'EXPIRED' });
  await announced().toBe('导出“丁.xlsx”已生成，可以下载。');
});

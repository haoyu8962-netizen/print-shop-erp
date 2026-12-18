import { flushSync } from 'react-dom';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { page } from 'vitest/browser';
import '@/app/globals.css';

const mocks = vi.hoisted(() => ({ list: vi.fn(), refresh: vi.fn() }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: mocks.refresh }) }));
vi.mock('@/actions/design-upload', () => ({
  listOrderItemDesignsAction: mocks.list, deleteOrderItemDesignAction: vi.fn(),
  signDesignUploadAction: vi.fn(), recordDesignUploadAction: vi.fn(), refreshDesignFilesAction: mocks.refresh,
}));
import { SavedItemDesigns } from '../SavedItemDesigns';

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.resetAllMocks();
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  flushSync(() => root.unmount());
  host.remove();
});

it('读取失败时不显示为没有设计图，重新读取后列出文件', async () => {
  mocks.list.mockRejectedValueOnce(new Error('network unavailable'));
  flushSync(() => root.render(<SavedItemDesigns orderId="order-1" orderItemId="item-1" />));
  await expect.element(page.getByRole('alert', { name: '设计文件列表没有读取成功' })).toBeVisible();
  await expect.element(page.getByText('暂无设计图', { exact: false })).not.toBeInTheDocument();
  await expect.element(page.getByRole('button', { name: '选择设计文件', exact: true })).not.toBeInTheDocument();

  mocks.list.mockResolvedValue({ ok: true, designs: [
    { id: 'design-1', fileName: '正面.cdr', fileType: 'CDR', fileUrl: '', fileSize: '2048' },
  ] });
  await page.getByRole('button', { name: '重新读取', exact: true }).click();
  await expect.element(page.getByText('设计文件（1）', { exact: true })).toBeVisible();
  await expect.element(page.getByText('正面.cdr', { exact: true })).toBeVisible();
  await expect.element(page.getByRole('alert')).not.toBeInTheDocument();
  expect(mocks.refresh).not.toHaveBeenCalled();
});

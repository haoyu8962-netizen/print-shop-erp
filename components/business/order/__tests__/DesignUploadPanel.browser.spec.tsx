import { flushSync } from 'react-dom';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { page } from 'vitest/browser';
import '@/app/globals.css';

const mocks = vi.hoisted(() => ({
  upload: vi.fn(),
  remove: vi.fn(),
  refresh: vi.fn(),
  routerRefresh: vi.fn(),
  busy: vi.fn(),
}));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: mocks.routerRefresh }),
}));
vi.mock('@/actions/design-upload', () => ({
  deleteOrderItemDesignAction: mocks.remove,
  refreshDesignFilesAction: mocks.refresh,
}));
vi.mock('@/components/business/order/design-upload-client', () => ({
  prepareDesignFile: (file: File) => ({ ok: true, value: { file } }),
  uploadOrderItemDesignFile: mocks.upload,
}));
import { DesignUploadPanel } from '../DesignUploadPanel';

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.resetAllMocks();
  mocks.refresh.mockResolvedValue(undefined);
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  flushSync(() =>
    root.render(
      <DesignUploadPanel
        orderId="order-1"
        orderItemId="item-1"
        canEdit
        onBusyChange={mocks.busy}
        designs={[
          {
            id: 'design-1',
            fileName: 'production.cdr',
            fileType: 'CDR',
            fileSize: '1024',
            fileUrl: '',
          },
        ]}
      />,
    ),
  );
});
afterEach(() => {
  flushSync(() => root.unmount());
  host.remove();
});

it('locks deletion and reports busy while uploading, then refreshes the saved file list', async () => {
  let complete!: (result: { ok: boolean }) => void;
  mocks.upload.mockImplementation(
    () =>
      new Promise((resolve) => {
        complete = resolve;
      }),
  );
  await page
    .getByLabelText('上传设计文件', { exact: true })
    .upload(new File(['design'], 'design.png', { type: 'image/png' }));
  await expect.poll(() => mocks.upload.mock.calls.length).toBe(1);
  await expect
    .element(page.getByRole('button', { name: '删除', exact: true }))
    .toBeDisabled();
  await expect.poll(() => mocks.busy.mock.lastCall?.[0]).toBe(true);
  complete({ ok: true });
  await expect.element(page.getByText('已上传 1 个设计文件')).toBeVisible();
  await expect.poll(() => mocks.refresh.mock.calls.length).toBe(1);
  await expect
    .element(page.getByRole('button', { name: '删除', exact: true }))
    .toBeEnabled();
  await expect.poll(() => mocks.busy.mock.lastCall?.[0]).toBe(false);
});

it('没有收到上传结果时重新读取列表，重新上传沿用这次选择的文件，已成功的不再上传', async () => {
  mocks.upload
    .mockResolvedValueOnce({ ok: true })
    .mockResolvedValueOnce({ ok: false, unconfirmed: true, message: '没有收到保存结果，请检查网络后重试；已保存的文件不会重复' })
    .mockResolvedValueOnce({ ok: false, unconfirmed: true, message: '没有收到保存结果，请检查网络后重试；已保存的文件不会重复' })
    .mockResolvedValue({ ok: true });
  const input = page.getByLabelText('上传设计文件', { exact: true });
  await input.upload(['正面.png', '背面.png'].map((name) => new File(['design'], name, { type: 'image/png' })));
  await expect.element(page.getByRole('alert')).toHaveTextContent('已上传 1 个；背面.png：没有收到保存结果');
  await expect.poll(() => mocks.refresh.mock.calls.length).toBe(1);

  // 只剩没有结果的文件时也要重新读取列表。
  const retry = page.getByRole('button', { name: '重新上传 1 个文件', exact: true });
  await retry.click();
  await expect.poll(() => mocks.refresh.mock.calls.length).toBe(2);
  await retry.click();
  await expect.element(page.getByText('已上传 1 个设计文件')).toBeVisible();
  await expect.element(page.getByRole('button', { name: /^重新上传/ })).not.toBeInTheDocument();
  const prepared = mocks.upload.mock.calls.map(([call]) => call.prepared);
  expect(prepared.map((item) => item.file.name)).toEqual(['正面.png', '背面.png', '背面.png', '背面.png']);
  expect(new Set(prepared.slice(1)).size).toBe(1);
});

it('上传或删除后列表没有读取成功时说明原因，保留待重新上传的文件，并可重新读取', async () => {
  const unread = page.getByRole('alert', { name: '设计文件列表没有读取成功', exact: true });
  const readAgain = page.getByRole('button', { name: '重新读取', exact: true });
  const retry = page.getByRole('button', { name: '重新上传 1 个文件', exact: true });
  mocks.refresh.mockRejectedValue(new Error('network unavailable'));
  mocks.upload
    .mockResolvedValueOnce({ ok: true })
    .mockResolvedValueOnce({ ok: false, message: '上传过程中断（网络错误），请重试' });
  await page.getByLabelText('上传设计文件', { exact: true })
    .upload(['正面.png', '背面.png'].map((name) => new File(['design'], name, { type: 'image/png' })));
  await expect.element(unread).toBeVisible();
  await expect.element(page.getByText('已上传 1 个；背面.png：上传过程中断（网络错误），请重试', { exact: true })).toBeVisible();
  await expect.element(retry).toBeEnabled();

  await readAgain.click();
  await expect.poll(() => mocks.refresh.mock.calls.length).toBe(2);
  await expect.element(unread).toBeVisible();
  mocks.refresh.mockResolvedValue(undefined);
  await readAgain.click();
  await expect.element(unread).not.toBeInTheDocument();
  await expect.element(retry).toBeEnabled();

  mocks.refresh.mockRejectedValue(new Error('network unavailable'));
  mocks.remove.mockResolvedValue({ ok: true });
  await page.getByRole('button', { name: '删除', exact: true }).click();
  await expect.element(unread).toBeVisible();
  await expect.element(retry).toBeEnabled();
  // 客户端路由刷新取数失败会离开当前页面，不能用在这里。
  expect(mocks.routerRefresh).not.toHaveBeenCalled();
});

it('locks upload during deletion and recovers controls after an unconfirmed network result', async () => {
  let reject!: (error: Error) => void;
  mocks.remove.mockImplementation(
    () =>
      new Promise((_, fail) => {
        reject = fail;
      }),
  );
  await page.getByRole('button', { name: '删除', exact: true }).click();
  await expect
    .element(page.getByRole('button', { name: '选择设计文件', exact: true }))
    .toBeDisabled();
  await expect
    .element(page.getByLabelText('上传设计文件', { exact: true }))
    .toBeDisabled();
  reject(new Error('network unavailable'));
  await expect
    .element(page.getByRole('alert'))
    .toHaveTextContent('删除结果未确认');
  await expect
    .element(page.getByRole('button', { name: '选择设计文件', exact: true }))
    .toBeEnabled();
  await expect.poll(() => mocks.busy.mock.lastCall?.[0]).toBe(false);
  expect(mocks.refresh).not.toHaveBeenCalled();
});

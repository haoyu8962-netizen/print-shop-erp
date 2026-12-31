import { flushSync } from 'react-dom';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { commands, page, userEvent } from 'vitest/browser';
import { waitForStableLayout } from '@/tests/browser/wait-for-layout';
import '@/app/globals.css';

const mocks = vi.hoisted(() => ({ setOutOfStock: vi.fn() }));
vi.mock('@/actions/owner-materials', () => ({ setPaperOutOfStockAction: mocks.setOutOfStock }));

import { TogglePaperOutOfStockButton } from '../TogglePaperOutOfStockButton';

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.resetAllMocks();
  host = document.createElement('div');
  host.className = 'admin-viewport bg-background p-4 text-foreground';
  document.body.append(host);
  root = createRoot(host);
  document.documentElement.lang = 'zh-CN';
});
afterEach(() => {
  flushSync(() => root.unmount());
  host.remove();
});

function render(outOfStock: boolean) {
  flushSync(() =>
    root.render(
      <main>
        <h1>编辑纸张</h1>
        <TogglePaperOutOfStockButton paperId="paper-1" outOfStock={outOfStock} />
      </main>,
    ),
  );
}

it('asks for confirmation with the supply change before marking a paper out of stock', async () => {
  mocks.setOutOfStock.mockResolvedValue({ status: 'success', message: '纸张已标记为缺货' });
  render(false);

  await page.getByRole('button', { name: '标记缺货', exact: true }).click();
  const dialog = page.getByRole('alertdialog', { name: '标记缺货' });
  await expect.element(dialog).toBeVisible();
  await expect.element(dialog).toHaveTextContent(/供应状态.*正常供应.*缺货/);
  await expect.element(dialog).toHaveTextContent('新工单不能选用这种纸张');
  expect(mocks.setOutOfStock).not.toHaveBeenCalled();
  await waitForStableLayout();
  expect(await commands.checkShellAccessibility('[role="alertdialog"]')).toEqual([]);

  await dialog.getByRole('button', { name: '标记缺货', exact: true }).click();
  await vi.waitFor(() => expect(mocks.setOutOfStock).toHaveBeenCalledTimes(1));
  expect(mocks.setOutOfStock.mock.calls[0]!.slice(0, 3)).toEqual(['paper-1', true, null]);
  expect(mocks.setOutOfStock.mock.calls[0]![3]).toBeInstanceOf(FormData);
  await expect.element(page.getByText('纸张已标记为缺货')).toBeVisible();

  // 保存后页面按新状态重渲：按钮换成恢复供应，上一次的结果提示仍在。
  render(true);
  await expect.element(page.getByRole('button', { name: '恢复供应', exact: true })).toBeVisible();
  await expect.element(page.getByText('纸张已标记为缺货')).toBeVisible();
});

it('does nothing when the confirmation is dismissed', async () => {
  render(false);

  await page.getByRole('button', { name: '标记缺货', exact: true }).click();
  await expect.element(page.getByRole('alertdialog')).toBeVisible();
  await userEvent.keyboard('{Escape}');

  await expect.element(page.getByRole('alertdialog')).not.toBeInTheDocument();
  expect(mocks.setOutOfStock).not.toHaveBeenCalled();
});

it('restores supply and reports a rejected change', async () => {
  mocks.setOutOfStock.mockResolvedValue({ status: 'error', message: '目标纸张不存在或不属于纸张分类' });
  render(true);

  await page.getByRole('button', { name: '恢复供应', exact: true }).click();
  const dialog = page.getByRole('alertdialog', { name: '恢复供应' });
  await expect.element(dialog).toHaveTextContent(/供应状态.*缺货.*正常供应/);
  await dialog.getByRole('button', { name: '恢复供应', exact: true }).click();

  await vi.waitFor(() => expect(mocks.setOutOfStock).toHaveBeenCalledTimes(1));
  expect(mocks.setOutOfStock.mock.calls[0]!.slice(0, 2)).toEqual(['paper-1', false]);
  await expect.element(page.getByText('供应状态没有保存')).toBeVisible();
  await expect.element(page.getByText('目标纸张不存在或不属于纸张分类')).toBeVisible();
});

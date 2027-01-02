import type { ReactNode } from 'react';
import { flushSync } from 'react-dom';
import { createRoot, type Root } from 'react-dom/client';
import { page } from 'vitest/browser';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import '@/app/globals.css';

const actions = vi.hoisted(() => ({ confirm: vi.fn() }));
vi.mock('@/actions/historical-blank-price', () => ({ confirmHistoricalBlankPriceAction: actions.confirm }));
vi.mock('@/components/ui-business', async () => ({
  ...await import('@/components/ui-business/ConfirmActionDialog'),
  ...await import('@/components/ui-business/ActionNotice'),
  ...await import('@/components/ui-business/useRecoverableActionState'),
  DisabledReason: ({ children }: { children: ReactNode }) => children,
}));
import { HistoricalBlankPriceEditor } from '../HistoricalBlankPriceEditor';

type Items = Array<{ id: string; label: string; unitPrice: string | null }>;
let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.resetAllMocks();
  host = document.createElement('div');
  host.className = 'admin-viewport mx-auto max-w-[880px] bg-background p-4 text-foreground';
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => { root.unmount(); host.remove(); });

function render(items: Items, priceRevision: number) {
  flushSync(() => root.render(<HistoricalBlankPriceEditor orderId="order-1" orderRevision={3}
    priceRevision={priceRevision} items={items} />));
}

it('已保存的材料单价在填写期间被更新时保留输入并提示核对', async () => {
  const items: Items = [
    { id: 'a', label: '第 1 款', unitPrice: '0.1300' },
    { id: 'b', label: '第 2 款', unitPrice: '0.1300' },
  ];
  render(items, 4);
  await page.getByText('历史材料单价').click();
  const inputs = page.getByRole('textbox');
  await inputs.nth(0).fill('0.1234');
  await inputs.nth(1).fill('0.2345');
  render([{ ...items[0]!, unitPrice: '0.1250' }, items[1]!], 5);
  await expect.element(page.getByText('已保存的材料单价已更新为 0.1250 元 / 个，请核对后再确认。')).toBeVisible();
  await expect.element(inputs.nth(0)).toHaveValue('0.1234');
  await expect.element(inputs.nth(1)).toHaveValue('0.2345');
  expect(page.getByText(/已保存的材料单价已更新/).elements()).toHaveLength(1);
});

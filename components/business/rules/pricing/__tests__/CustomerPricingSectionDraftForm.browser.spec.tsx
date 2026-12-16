import type { ComponentProps } from 'react';
import { flushSync } from 'react-dom';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import '@/app/globals.css';
// Link is a framework boundary; Vite does not inject Next's process definitions.
vi.mock('next/link', () => ({
  default: ({ prefetch, ...props }: ComponentProps<'a'> & { prefetch?: boolean }) => {
    void prefetch;
    return <a {...props} />;
  },
  useLinkStatus: () => ({ pending: false }),
}));
vi.mock('next/form', () => ({ default: (props: ComponentProps<'form'>) => <form {...props} /> }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn(), replace: vi.fn() }) }));

import type { CustomerPriceBookMutationResult } from '@/actions/customer-price-books.types';
import { CustomerPricingSectionDraftForm } from '../CustomerPricingSectionDraftForm';
import { CustomerShipPricingSectionView } from '../CustomerPricingSectionViews';

const REJECTED = '价格须为非负数字';
const saveAction = vi.fn<() => Promise<CustomerPriceBookMutationResult>>();
let host: HTMLDivElement;
let root: Root;

const field = (id: string, value: string | null, editable = true) => ({ id, value, editable });

function render(draftVersion: string, single: string, mixed: string) {
  flushSync(() => root.render(
    <CustomerPricingSectionDraftForm draftVersion={draftVersion} saveAction={saveAction}>
      <CustomerShipPricingSectionView
        box={[]}
        bag={{ normalFee: field('single', single), mixedFee: field('mixed', mixed) }}
        carton={{
          tiers: [],
          segmentLength: field('segment-length', null, false),
          segmentFee: field('segment-fee', null, false),
        }}
        shipping={{ unitWeights: [], maxQuantity: field('max-quantity', null, false), zones: [] }}
      />
    </CustomerPricingSectionDraftForm>,
  ));
}

const single = () => page.getByRole('spinbutton', { name: /^单款入袋/ });
const mixed = () => page.getByRole('spinbutton', { name: /^混装/ });
const save = () => page.getByRole('button', { name: '保存调价草稿', exact: true });

beforeEach(() => {
  saveAction.mockReset();
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  flushSync(() => root.unmount());
  host.remove();
});

// 提交后自动重置的拦截依赖 Next 自带的 React，由 tests/e2e/price-draft-unsaved-input.spec.ts 覆盖。
it('草稿未变时刷新保留已填价格，草稿更新后改为最新价格并撤掉旧提示', async () => {
  saveAction.mockResolvedValue({ status: 'error', message: REJECTED });
  render('draft:1', '0.15', '0.2');
  await single().fill('0.35');
  await save().click();
  await expect.element(page.getByRole('alert')).toHaveTextContent(REJECTED);
  await single().fill('0.35');
  await mixed().fill('-1');

  render('draft:1', '0.15', '0.2');
  await expect.element(single()).toHaveValue(0.35);
  await expect.element(mixed()).toHaveValue(-1);
  await expect.element(save()).toBeEnabled();

  render('draft:2', '0.15', '0.25');
  await expect.element(single()).toHaveValue(0.15);
  await expect.element(mixed()).toHaveValue(0.25);
  await expect.element(page.getByRole('alert')).not.toBeInTheDocument();
  await expect.element(save()).toBeDisabled();

  await single().fill('0.4');
  await expect.element(save()).toBeEnabled();
});

it('等待保存结果时停用全部价格，被拒后焦点回到原输入框', async () => {
  let reject = () => {};
  saveAction.mockImplementation(() => new Promise((resolve) => {
    reject = () => resolve({ status: 'error', message: REJECTED });
  }));
  render('draft:1', '0.15', '0.2');
  await mixed().fill('-1');
  await userEvent.keyboard('{Enter}');
  await expect.element(page.getByRole('button', { name: '正在保存…', exact: true })).toBeDisabled();
  await expect.element(single()).toBeDisabled();
  await expect.element(mixed()).toBeDisabled();

  reject();
  await expect.element(page.getByRole('alert')).toHaveTextContent(REJECTED);
  await expect.element(single()).toBeEnabled();
  await expect.element(mixed()).toHaveFocus();
});

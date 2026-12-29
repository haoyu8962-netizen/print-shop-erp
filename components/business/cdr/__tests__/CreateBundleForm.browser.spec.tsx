import type { AnchorHTMLAttributes } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: vi.fn() }),
}));

vi.mock('next/link', () => ({
  __esModule: true,
  default: ({
    href,
    children,
    className,
  }: AnchorHTMLAttributes<HTMLAnchorElement> & {
    href: string;
    prefetch?: boolean;
  }) => (
    <a href={href} className={className}>
      {children}
    </a>
  ),
}));

vi.mock('@/actions/foreman-cdr', () => ({
  createBundleAction: vi.fn(),
}));

import type { ComponentProps } from 'react';
import { page } from 'vitest/browser';
import { createBundleAction } from '@/actions/foreman-cdr';
import { CreateBundleForm } from '../CreateBundleForm';

async function settleEffects() {
  await new Promise<void>((resolve) => {
    requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
  });
}

const noRecords = Promise.resolve(null);

type Eligible = ComponentProps<typeof CreateBundleForm>['eligible'];

function candidate(key: string, cdrCount: number): Eligible[number] {
  return {
    id: `order-${key}`,
    orderNo: `GD-${key}`,
    customName: `工单 ${key}`,
    externalSalesName: '桂林',
    submittedAt: '2026-08-24T01:00:00.000Z',
    cdrCount,
  };
}

async function withForm(eligible: Eligible, run: (view: {
  render: (next: Eligible) => void;
  submittedIds: () => FormDataEntryValue[][];
}) => Promise<void>) {
  const action = vi.mocked(createBundleAction);
  action.mockReset();
  const submittedIds: FormDataEntryValue[][] = [];
  action.mockImplementation(async (_previous, formData) => {
    submittedIds.push(formData.getAll('orderIds'));
    return submittedIds.length === 1
      ? { status: 'error', message: 'CDR 文件读取或打包失败，请核对附件后重试' }
      : { status: 'queued', bundleId: 'bundle', jobId: `job-${submittedIds.length}`, fileCount: 2 };
  });
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const render = (next: Eligible) => flushSync(() => root.render(
    <CreateBundleForm from="2026-08-24" to="2026-08-24" eligible={next} recentBundles={noRecords} />,
  ));
  try {
    render(eligible);
    await run({ render, submittedIds: () => submittedIds });
  } finally {
    flushSync(() => root.unmount());
    host.remove();
  }
}

it('失败与受理后再次提交，提交内容都与页面勾选一致', async () => {
  await withForm([candidate('A', 1), candidate('B', 2)], async ({ submittedIds }) => {
    const submit = page.getByRole('button', { name: '生成下载包' });
    const orderA = page.getByRole('checkbox', { name: '选择工单 GD-A' });
    await orderA.click();
    await expect.element(page.getByText('已选 1 单，共 2 个 CDR 文件')).toBeVisible();

    await submit.click();
    await expect.element(page.getByRole('alert')).toHaveTextContent('CDR 文件读取或打包失败');
    await submit.click();
    await expect.element(page.getByText(/回执 job-2/)).toBeVisible();
    await submit.click();
    await expect.element(page.getByText(/回执 job-3/)).toBeVisible();
    expect(submittedIds()).toEqual([['order-B'], ['order-B'], ['order-B']]);
    await expect.element(orderA).not.toBeChecked();
    await expect.element(page.getByText('已选 1 单，共 2 个 CDR 文件')).toBeVisible();
    // 提交后重新勾选由 tests/e2e/cdr-bundle.spec.ts 覆盖：此处的 React 版本自动重置表单时不触发 onReset。
  });
});

it('候选工单更新后，数量、全选状态和提交内容只按当前候选计算', async () => {
  await withForm([candidate('A', 1), candidate('B', 2)], async ({ render, submittedIds }) => {
    await page.getByRole('checkbox', { name: '选择工单 GD-A' }).click();
    render([candidate('A', 1), candidate('C', 4)]);
    await expect.element(page.getByText('已选 0 单，共 0 个 CDR 文件')).toBeVisible();
    await expect.element(page.getByRole('button', { name: '生成下载包' })).toBeDisabled();

    const all = page.getByRole('checkbox', { name: '全选 / 全不选' });
    await expect.element(all).not.toBeChecked();
    await page.getByRole('checkbox', { name: '选择工单 GD-C' }).click();
    await expect.element(page.getByText('已选 1 单，共 4 个 CDR 文件')).toBeVisible();
    await expect.element(all).toBePartiallyChecked();
    await page.getByRole('button', { name: '生成下载包' }).click();
    await expect.element(page.getByRole('alert')).toBeVisible();
    expect(submittedIds()).toEqual([['order-C']]);
  });
});

it('只提示离开候选的已选工单，候选清空时提示仍在，全选后按当前候选重新开始', async () => {
  await withForm([candidate('A', 1), candidate('B', 2), candidate('C', 4)], async ({ render }) => {
    await page.getByRole('checkbox', { name: '选择工单 GD-A' }).click();
    // A 未勾选，离开候选不提示。
    render([candidate('B', 2), candidate('C', 4)]);
    await expect.element(page.getByText(/已不在候选中/)).not.toBeInTheDocument();

    render([candidate('C', 4), candidate('D', 8)]);
    await expect.element(page.getByText('1 个已选工单已不在候选中：GD-B', { exact: true })).toBeVisible();
    await expect.element(page.getByText('已选 1 单，共 4 个 CDR 文件')).toBeVisible();

    render([]);
    await expect.element(page.getByText('2 个已选工单已不在候选中：GD-B、GD-C', { exact: true })).toBeVisible();
    await expect.element(page.getByRole('button', { name: '生成下载包' })).toBeDisabled();

    render([candidate('C', 4), candidate('D', 8)]);
    await page.getByRole('checkbox', { name: '全选 / 全不选' }).click();
    await expect.element(page.getByText('已选 2 单，共 12 个 CDR 文件')).toBeVisible();
    await expect.element(page.getByText(/已不在候选中/)).not.toBeInTheDocument();
  });
});

it('CDR 全选在部分勾选时保留 mixed 语义与 FormData', async () => {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);

  try {
    flushSync(() =>
      root.render(
        <CreateBundleForm
          from="2026-08-24"
          to="2026-08-24"
          eligible={[
            {
              id: 'order-1',
              orderNo: '20260824001',
              customName: '中秋礼盒',
              externalSalesName: '桂林',
              submittedAt: '2026-08-24T01:00:00.000Z',
              cdrCount: 2,
            },
            {
              id: 'order-2',
              orderNo: '20260824002',
              customName: null,
              externalSalesName: '桂林',
              submittedAt: '2026-08-24T02:00:00.000Z',
              cdrCount: 3,
            },
          ]}
          recentBundles={noRecords}
        />,
      ),
    );
    await settleEffects();

    const form = host.querySelector<HTMLFormElement>('#cdr-bundle-form');
    const selectAll = host.querySelector<HTMLElement>(
      '[role="checkbox"][aria-label="全选 / 全不选"]',
    );
    const firstOrder = host.querySelector<HTMLElement>(
      '[role="checkbox"][aria-label="选择工单 20260824001"]',
    );

    expect(form).not.toBeNull();
    expect(
      [...host.querySelectorAll('tbody tr')].map(
        (row) => [...row.querySelectorAll('td')].slice(2, 4).map((cell) => cell.textContent),
      ),
    ).toEqual([['中秋礼盒', '桂林'], ['未命名工单', '桂林']]);
    expect(selectAll?.getAttribute('aria-checked')).toBe('true');
    expect(new FormData(form!).getAll('orderIds')).toEqual([
      'order-1',
      'order-2',
    ]);

    firstOrder?.click();
    await settleEffects();

    expect(selectAll?.getAttribute('aria-checked')).toBe('mixed');
    expect(selectAll?.hasAttribute('data-indeterminate')).toBe(true);
    expect(new FormData(form!).getAll('orderIds')).toEqual(['order-2']);

    selectAll?.click();
    await settleEffects();
    expect(selectAll?.getAttribute('aria-checked')).toBe('true');

    selectAll?.click();
    await settleEffects();
    expect(selectAll?.getAttribute('aria-checked')).toBe('false');
    expect(new FormData(form!).getAll('orderIds')).toEqual([]);
  } finally {
    flushSync(() => root.unmount());
    host.remove();
  }
});

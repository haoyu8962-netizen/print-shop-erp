import { waitForStableLayout } from '@/tests/browser/wait-for-layout';
import type { ComponentProps } from 'react';
import { flushSync } from 'react-dom';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { commands, page, userEvent } from 'vitest/browser';
import { Sidebar, SidebarInset, SidebarProvider } from '@/components/ui/sidebar';
import {
  WORKBENCH_CATALOG,
  WORKBENCH_CRAFTS,
} from '@/lib/workbench/__tests__/item-fixtures';
import {
  OrderItemPricingRoute,
  OrderLamination,
} from '@/generated/prisma/enums';
import type { WorkbenchQuoteResult } from '@/lib/workbench/quote';
import '@/app/globals.css';

const mocks = vi.hoisted(() => ({ quote: vi.fn(), push: vi.fn() }));
vi.mock('@/actions/workbench', () => ({
  quoteWorkbenchItemAction: mocks.quote,
}));
vi.mock('@/actions/create-order-quote', () => ({ quoteSampleOrderAction: vi.fn() }));
vi.mock('@/actions/order', () => ({ createOrderAction: vi.fn(), submitOrderAction: vi.fn(), readOrderSubmissionResultAction: vi.fn(), findCreatedOrdersAction: vi.fn() }));
vi.mock('@/actions/design-upload', () => ({ signDesignUploadAction: vi.fn(), recordDesignUploadAction: vi.fn(), deleteOrderItemDesignAction: vi.fn(),
  listOrderItemDesignsAction: vi.fn(async () => ({ ok: true, designs: [] })), refreshDesignFilesAction: vi.fn() }));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: mocks.push, replace: mocks.push }),
}));
vi.mock('next/image', () => ({
  default: ({ alt }: { alt: string }) => <span>{alt}</span>,
}));
vi.mock('next/link', () => ({
  __esModule: true,
  default: ({
    prefetch: _prefetch,
    ...props
  }: ComponentProps<'a'> & { prefetch?: boolean }) => {
    void _prefetch;
    return <a {...props} />;
  },
}));
import { SalesWorkbench } from '../SalesWorkbench';
import { SALES_SCENARIOS } from '@/lib/workbench/knowledge';

const options = WORKBENCH_CATALOG;
const success: WorkbenchQuoteResult = {
  status: 'success',
  quote: {
    baseAmount: '365.00',
    suggestedAmount: '492.75',
    markupAmount: '127.75',
    lines: [
      { name: '基础加工费', rate: '0.325', units: '1000', amount: '325.00' },
      { name: '烫金费', rate: '0.04', units: '1000', amount: '40.00' },
    ],
    needsPricing: false,
    plateFeePending: true,
    processingVersion: 1,
  },
};
let host: HTMLDivElement;
let root: Root;
beforeEach(async () => {
  await commands.setReducedMotion(false);
  expect(matchMedia('(prefers-reduced-motion: reduce)').matches).toBe(false);
  vi.clearAllMocks();
  sessionStorage.clear();
  mocks.quote.mockResolvedValue(success);
  document.documentElement.lang = 'zh-CN';
  host = document.createElement('div');
  host.dataset.testid = 'workbench-fixture';
  host.className = 'admin-viewport p-4';
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await commands.setReducedMotion(false);
  flushSync(() => root.unmount());
  host.remove();
  document.documentElement.classList.remove('dark');
});
function render(unavailable = false, catalog = options) {
  flushSync(() =>
    root.render(
      <SalesWorkbench
        options={catalog}
        crafts={WORKBENCH_CRAFTS}
        draftScope="sales"
        catalogUnavailable={unavailable}
      />,
    ),
  );
}
function geometry(width: number) {
  expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);
  if (width === 320) {
    const tab = page.getByRole('button', { name: '纸张与规格' }).element();
    const label = document.createRange();
    label.selectNodeContents(tab);
    expect(label.getBoundingClientRect().height).toBeLessThanOrEqual(
      parseFloat(getComputedStyle(tab).lineHeight),
    );
  }
  // Match the shared ui-gates contract: Base UI's aria-hidden form inputs
  // are not touch controls; their visible combobox triggers are checked.
  if (width <= 768)
    for (const element of host.querySelectorAll(
      'button, input:not([type="hidden"]):not([aria-hidden="true"]), a, summary',
    )) {
      if (!(element instanceof HTMLElement) || !element.checkVisibility())
        continue;
      const box = element.getBoundingClientRect();
      expect(
        box.height,
        element.textContent ?? element.tagName,
      ).toBeGreaterThanOrEqual(44);
      expect(
        box.width,
        element.textContent ?? element.tagName,
      ).toBeGreaterThanOrEqual(44);
    }
}
describe('sales workbench responsive gates', () => {
  for (const [width, height] of [
    [320, 568],
    [375, 667],
    [390, 844],
    [393, 852],
    [430, 932],
    [768, 1024],
    [1024, 768],
    [1280, 800],
    [1920, 1080],
  ]) {
    for (const theme of ['light', 'dark'])
      it(`${width}×${height} ${theme}`, async () => {
        await page.viewport(width!, height!);
        document.documentElement.classList.toggle('dark', theme === 'dark');
        render();
        await waitForStableLayout(host);
        for (const name of ['报价计算', '纸张与规格', '话术应对']) {
          await page.getByRole('button', { name, exact: true }).click();
          if (name === '话术应对')
            await userEvent.click(
              page.getByText('太贵了，能不能优惠点', { exact: true }),
            );
          await waitForStableLayout(host);
          geometry(width!);
          expect(
            await commands.checkShellAccessibility(
              '[data-testid="workbench-fixture"]',
            ),
          ).toEqual([]);
        }
      });
  }
});
it('keeps the workbench centered when switching between short and scrolling sections', async () => {
  await page.viewport(1641, 1038);
  const html = document.documentElement;
  const originalGutter = getComputedStyle(html).scrollbarGutter;
  render();
  const nav = page.getByRole('navigation', { name: '工作台分区' });
  const left = () => nav.element().getBoundingClientRect().left;
  await page.getByRole('group', { name: '工单类型' })
    .getByRole('button', { name: '彩印', exact: true }).click();
  await waitForStableLayout(host);
  expect(html.scrollHeight).toBeLessThanOrEqual(innerHeight);
  const initial = left();
  await nav.getByRole('button', { name: '话术应对' }).click();
  await waitForStableLayout(host);
  expect(html.scrollHeight).toBeGreaterThan(innerHeight);
  expect(left()).toBe(initial);
  // 无界面浏览器可能隐藏系统滚动条，仍需检查滚动区域是否预留。
  expect(getComputedStyle(html).scrollbarGutter).toBe('stable');
  await nav.getByRole('button', { name: '报价计算' }).click();
  await waitForStableLayout(host);
  expect(left()).toBe(initial);
  flushSync(() => root.render(null));
  expect(getComputedStyle(html).scrollbarGutter).toBe(originalGutter);
});

it('keeps the workbench usable with an expanded sidebar and 200% text at 768px', async () => {
  await page.viewport(768, 1024);
  const html = document.documentElement;
  const previous = html.style.fontSize;
  try {
    html.style.fontSize = '32px';
    host.className = '';
    flushSync(() => root.render(
      <SidebarProvider className="admin-viewport" defaultOpen>
        <Sidebar />
        <SidebarInset className="min-w-0">
          <div className="admin-safe-inline">
            <SalesWorkbench options={options} crafts={WORKBENCH_CRAFTS} draftScope="sales" />
          </div>
        </SidebarInset>
      </SidebarProvider>,
    ));
    await expect.element(page.getByText('费用明细 · 第 1 版')).toBeVisible();
    await waitForStableLayout(host);
    expect(html.scrollWidth).toBeLessThanOrEqual(html.clientWidth);
    const nav = page.getByRole('navigation', { name: '工作台分区' });
    for (const button of nav.element().querySelectorAll('button')) {
      expect(button.scrollHeight).toBeLessThanOrEqual(button.clientHeight);
      expect(button.scrollWidth).toBeLessThanOrEqual(button.clientWidth);
    }
  } finally {
    html.style.fontSize = previous;
  }
});

async function quotePositions() {
  await waitForStableLayout(host);
  const heading = page.getByRole('heading', { name: '加工费参考报价' });
  const markup = page.getByRole('spinbutton', { name: '加工费加价比例（%）' });
  const refresh = page.getByRole('button', { name: /^(刷新报价|正在计算…|重试报价)$/ });
  const create = page.getByRole('button', { name: '按此款式新建工单' });
  // 窄屏上款式字段与报价纵向排列，按报价标题衡量卡片内部的移动。
  const top = heading.element().getBoundingClientRect().top;
  return [markup, refresh, create].map(
    (control) => control.element().getBoundingClientRect().top - top,
  );
}

const quoteViewports = [[1641, 1038], [320, 568]] as const;
it.each(quoteViewports)('keeps quote controls in place while replacing a stale price at %i×%i', async (width, height) => {
  await page.viewport(width, height);
  render();
  const price = page.getByRole('status').getByText('¥ 492.75', { exact: true });
  const create = page.getByRole('button', { name: '按此款式新建工单' });
  await expect.element(price).toBeVisible();
  const original = await quotePositions();
  const next = Promise.withResolvers<WorkbenchQuoteResult>();
  mocks.quote.mockReturnValueOnce(next.promise);
  await page.getByRole('group', { name: '工单类型' })
    .getByRole('button', { name: '彩印', exact: true }).click();
  await expect.element(price).not.toBeInTheDocument();
  await expect.element(page.getByText('¥ 365.00', { exact: true })).not.toBeInTheDocument();
  await expect.element(page.getByText('¥ 127.75', { exact: true })).not.toBeInTheDocument();
  expect(await quotePositions()).toEqual(original);
  await expect.element(page.getByRole('status')).toHaveTextContent('正在计算');
  await expect.element(create).toBeDisabled();
  expect(await quotePositions()).toEqual(original);
  next.resolve(success);
  await expect.element(price).toBeVisible();
  await expect.element(create).toBeEnabled();
  expect(await quotePositions()).toEqual(original);
});

it.each(quoteViewports)('keeps quote controls in place for expanded fees and manual pricing at %i×%i', async (width, height) => {
  await page.viewport(width, height);
  render();
  const details = page.getByText('费用明细 · 第 1 版');
  await expect.element(details).toBeVisible();
  const original = await quotePositions();
  await details.click();
  await expect.element(page.getByText('烫金费', { exact: true })).toBeVisible();
  expect(await quotePositions()).toEqual(original);
  const reasons = [
    '所选数量暂无专版烫金价格，请联系管理员核价',
    '所选纸张暂无专版烫金价格，请选择其他纸张或联系管理员核价',
  ];
  mocks.quote.mockResolvedValueOnce({
    status: 'success',
    quote: {
      ...success.quote,
      baseAmount: null,
      suggestedAmount: null,
      markupAmount: null,
      lines: [],
      needsPricing: true,
      pricingReasons: reasons,
    },
  });
  await page.getByRole('spinbutton', { name: '数量', exact: true }).fill('9999999');
  await expect.element(page.getByText('烫金费', { exact: true })).not.toBeInTheDocument();
  await expect.element(page.getByText(reasons.join('；'))).toBeVisible();
  await expect.element(page.getByRole('status')).toHaveTextContent('待核价');
  await expect.element(page.getByRole('status')).toHaveAccessibleDescription(reasons.join('；'));
  expect(await quotePositions()).toEqual(original);
});

it('searches, clears empty results, copies a reply and displays failures', async () => {
  await page.viewport(393, 852);
  render();
  await page.getByRole('button', { name: '话术应对', exact: true }).click();
  await page
    .getByRole('textbox', { name: '搜索销售话术' })
    .fill('不存在的场景');
  await expect.element(page.getByText('没有匹配的话术')).toBeVisible();
  await page.getByRole('button', { name: '清除筛选' }).click();
  await page
    .getByRole('textbox', { name: '搜索销售话术' })
    .fill('感觉纸质好薄');
  await page.getByText('感觉纸质好薄', { exact: true }).click();
  const write = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();
  await page.getByRole('button', { name: '复制话术：感觉纸质好薄' }).click();
  expect(write).toHaveBeenCalledWith(expect.stringContaining('纸的名称、克重'));
  await expect.element(page.getByText(/^已复制话术/)).toBeVisible();
  write.mockRejectedValueOnce(new Error('denied'));
  await page.getByRole('button', { name: '复制话术：感觉纸质好薄' }).click();
  await expect
    .element(page.getByText(/话术复制失败，请手动选择复制/))
    .toBeVisible();
  write.mockRestore();
});
it('keeps sales knowledge usable without the catalog', async () => {
  render(true);
  await expect.element(page.getByText('产品资料暂无法加载')).toBeVisible();
  await page.getByRole('button', { name: '话术应对', exact: true }).click();
  await expect.element(page.getByText('17 个应对场景')).toBeVisible();
});

it.each([...new Set(SALES_SCENARIOS.map(item => item.category))])('filters %s, opens and closes every scenario and copies each exact reply', async category => {
  render();
  await page.getByRole('button', { name: '话术应对', exact: true }).click();
  const write = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();
  try {
    await page.getByRole('button', { name: category, exact: true }).click();
    await expect
      .element(
        page.getByText(
          `${SALES_SCENARIOS.filter((item) => item.category === category).length} 个应对场景`,
        ),
      )
      .toBeVisible();
    for (const item of SALES_SCENARIOS.filter(
      (item) => item.category === category,
    )) {
      await page.getByText(item.title, { exact: true }).click();
      await expect
        .element(page.getByText(item.concern, { exact: true }))
        .toBeVisible();
      await expect
        .element(page.getByText(item.approach, { exact: true }))
        .toBeVisible();
      await expect
        .element(page.getByText(item.avoid, { exact: true }))
        .toBeVisible();
      await page
        .getByRole('button', { name: `复制话术：${item.title}`, exact: true })
        .click();
      expect(write).toHaveBeenLastCalledWith(item.reply);
      await page.getByText(item.title, { exact: true }).click();
      await expect
        .element(page.getByText(item.reply, { exact: true }))
        .not.toBeVisible();
    }
    await page.getByRole('button', { name: '全部', exact: true }).click();
    await expect.element(page.getByText('17 个应对场景')).toBeVisible();
  } finally {
    write.mockRestore();
  }
});

it('shows a paper weight once when its specification already contains that weight', async () => {
  render();
  await page.getByRole('button', { name: '纸张与规格', exact: true }).click();
  const materials = page.getByRole('region', {
    name: '纸张与规格',
    exact: true,
  });
  await expect
    .element(materials.getByText('160g', { exact: true }))
    .toBeVisible();
  await expect
    .element(materials.getByText('160g · 160g', { exact: true }))
    .not.toBeInTheDocument();
});

it('uses order conditions, calculates automatically and changes markup without requesting a new base', async () => {
  render();
  await expect.poll(() => mocks.quote.mock.calls.length).toBe(1);
  expect(mocks.quote.mock.calls[0]![0].item).toMatchObject({
    pricingRoute: 'STOCK_BLANK',
    quantity: 1000,
    productId: null,
    paperWeightGsm: 160,
  });
  await expect
    .element(page.getByText('¥ 492.75', { exact: true }))
    .toBeVisible();
  await page.getByRole('spinbutton', { name: '加工费加价比例（%）' }).fill('0');
  await expect
    .element(page.getByRole('status').getByText('¥ 365.00', { exact: true }))
    .toBeVisible();
  expect(mocks.quote).toHaveBeenCalledTimes(1);
  await page
    .getByRole('spinbutton', { name: '加工费加价比例（%）' })
    .fill('100');
  await expect
    .element(page.getByText('¥ 730.00', { exact: true }))
    .toBeVisible();
  expect(mocks.quote).toHaveBeenCalledTimes(1);
  await page
    .getByRole('spinbutton', { name: '加工费加价比例（%）' })
    .fill('-1');
  await expect.element(page.getByText('请输入 0–100 的整数')).toBeVisible();
  await expect
    .element(page.getByText('¥ 730.00', { exact: true }))
    .not.toBeInTheDocument();
});
it('uses shared lamination and printed-foil selectors without losing the selected material', async () => {
  render();
  await page
    .getByRole('group', { name: '工单类型' })
    .getByRole('button', { name: '彩印', exact: true })
    .click();
  await page
    .getByRole('group', { name: '覆膜' })
    .getByRole('button', { name: '触感膜', exact: true })
    .click();
  await page
    .getByRole('group', { name: '叠加烫金' })
    .getByRole('button', { name: '局部烫金', exact: true })
    .click();
  await expect
    .poll(() => mocks.quote.mock.calls.at(-1)?.[0]?.item)
    .toMatchObject({
      pricingRoute: OrderItemPricingRoute.COLOR_PRINT,
      lamination: OrderLamination.SOFT_TOUCH,
      hasLocalFoil: true,
      paperWeightGsm: 200,
    });
  await page
    .getByRole('group', { name: '叠加烫金' })
    .getByRole('button', { name: '专版烫金', exact: true })
    .click();
  await expect
    .poll(() => mocks.quote.mock.calls.at(-1)?.[0]?.item.hasLocalFoil)
    .toBe(false);
});
it('keeps administrator foil names selected and supports deselection without aliases or duplicates', async () => {
  render(false, {
    ...options,
    foilColors: [{ ...options.foilColors[0]!, name: '哑金' }],
  });
  const swatch = page.getByRole('button', { name: /^哑金(?:，第 \d 色)?$/ });
  await expect.element(swatch).toHaveAttribute('aria-pressed', 'true');
  await expect
    .poll(() => mocks.quote.mock.calls.at(-1)?.[0].item.frontFoilColors)
    .toEqual(['哑金']);
  await swatch.click();
  await expect.element(swatch).toHaveAttribute('aria-pressed', 'false');
  await swatch.click();
  await expect.element(swatch).toHaveAttribute('aria-pressed', 'true');
  await expect
    .poll(() => mocks.quote.mock.calls.at(-1)?.[0].item.frontFoilColors)
    .toEqual(['哑金']);
  await page.getByRole('button', { name: '按此款式新建工单' }).click();
  const id = new URL(
    mocks.push.mock.calls[0]![0],
    'http://localhost',
  ).searchParams.get('fromWorkbench');
  expect(
    JSON.parse(sessionStorage.getItem(`workbench-order:sales:${id}`)!).item
      .frontFoilColors,
  ).toEqual(['哑金']);
});
it('quotes and transfers the selected finishing for a COATED catalog paper', async () => {
  render(false, {
    ...options,
    products: options.products.map((product) =>
      product.id === 'color'
        ? { ...product, paperType: '200gCOATED' }
        : product,
    ),
    papers: options.papers.map((paper) =>
      paper.id === 'coated' ? { ...paper, name: 'COATED' } : paper,
    ),
  });
  await page
    .getByRole('group', { name: '工单类型' })
    .getByRole('button', { name: '彩印', exact: true })
    .click();
  const finishing = page
    .getByRole('group', { name: '覆膜' })
    .getByRole('button', { name: '触感膜', exact: true });
  await finishing.click();
  await expect.element(finishing).toHaveAttribute('aria-pressed', 'true');
  await expect
    .poll(() => mocks.quote.mock.calls.at(-1)?.[0].item.lamination)
    .toBe(OrderLamination.SOFT_TOUCH);
  await page.getByRole('button', { name: '按此款式新建工单' }).click();
  const id = new URL(
    mocks.push.mock.calls[0]![0],
    'http://localhost',
  ).searchParams.get('fromWorkbench');
  expect(
    JSON.parse(sessionStorage.getItem(`workbench-order:sales:${id}`)!).item
      .lamination,
  ).toBe(OrderLamination.SOFT_TOUCH);
});
it.each(quoteViewports)('rejects invalid quantities and stale asynchronous results, preserves focus, and retries failures at %i×%i', async (width, height) => {
  await page.viewport(width, height);
  render();
  await expect.poll(() => mocks.quote.mock.calls.length).toBe(1);
  const original = await quotePositions();
  let resolve!: (result: WorkbenchQuoteResult) => void;
  mocks.quote.mockImplementationOnce(
    () =>
      new Promise<WorkbenchQuoteResult>((done) => {
        resolve = done;
      }),
  );
  const quantity = page.getByRole('spinbutton', { name: '数量', exact: true });
  await quantity.fill('2000');
  await expect.poll(() => mocks.quote.mock.calls.length).toBe(2);
  await quantity.fill('0');
  resolve(success);
  await expect
    .element(page.getByText('¥ 492.75', { exact: true }))
    .not.toBeInTheDocument();
  await expect.element(quantity).toHaveFocus();
  expect(await quotePositions()).toEqual(original);
  mocks.quote.mockRejectedValueOnce(new Error('offline'));
  await quantity.fill('9999999');
  await expect
    .element(page.getByText('计算失败，请检查网络后重新计算'))
    .toBeVisible();
  expect(await quotePositions()).toEqual(original);
  await page.getByRole('button', { name: '重试报价' }).click();
  await expect
    .element(page.getByText('¥ 492.75', { exact: true }))
    .toBeVisible();
  expect(mocks.quote.mock.calls.at(-1)?.[0].item.quantity).toBe(9999999);
  expect(await quotePositions()).toEqual(original);
});
it('keeps missing prices unknown and passes only item conditions to order creation', async () => {
  mocks.quote.mockResolvedValue({
    status: 'success',
    quote: {
      ...success.quote,
      baseAmount: null,
      needsPricing: true,
      pricingReasons: ['该组合待管理员核价'],
    },
  });
  render();
  await expect.element(page.getByText('该组合待管理员核价')).toBeVisible();
  await expect
    .element(page.getByRole('status').getByText('待核价', { exact: true }))
    .toBeVisible();
  await page.getByRole('button', { name: '按此款式新建工单' }).click();
  expect(mocks.push).toHaveBeenCalledWith(
    expect.stringMatching(/^\/orders\/new\?fromWorkbench=/),
  );
  const id = new URL(
    mocks.push.mock.calls[0]![0],
    'http://localhost',
  ).searchParams.get('fromWorkbench');
  const transferred = JSON.parse(
    window.sessionStorage.getItem(`workbench-order:sales:${id}`)!,
  );
  expect(transferred.item).toMatchObject({
    productId: null,
    quantity: 1000,
  });
  expect(transferred.item).not.toHaveProperty('suggestedSubtotal');
  expect(transferred).not.toHaveProperty('markup');
});
it('resolves duplicated products only after explicit selection and never silently switches them', async () => {
  const catalog = {
    ...options,
    products: [
      ...options.products,
      { ...options.products[1]!, id: 'custom2', name: '专版烫金二' },
    ],
  };
  render(false, catalog);
  await page.getByRole('button', { name: '专版烫金', exact: true }).click();
  mocks.quote.mockClear();
  const select = page.getByRole('combobox', { name: '匹配产品' });
  await expect.element(select).toHaveValue('');
  expect(mocks.quote).not.toHaveBeenCalled();
  await userEvent.selectOptions(select, 'custom2');
  await expect
    .poll(() => mocks.quote.mock.calls.at(-1)?.[0].item.productId)
    .toBe('custom2');
  await page.getByRole('spinbutton', { name: '数量', exact: true }).fill('500');
  await expect
    .poll(() => mocks.quote.mock.calls.at(-1)?.[0].item.quantity)
    .toBe(500);
  expect(mocks.quote.mock.calls.at(-1)?.[0].item.productId).toBe('custom2');
});

/** 卸载后用新的材料目录重新打开工作台，打样内容从本机草稿恢复。 */
function reopen(catalog: typeof options) {
  flushSync(() => root.unmount());
  root = createRoot(host);
  mocks.quote.mockClear();
  render(false, catalog);
}
const storedProofItem = () => {
  const draft = sessionStorage.getItem('workbench-sample:v1:sales');
  return draft ? JSON.parse(draft).item : null;
};
const alternativePaper = { ...options.papers[0]!, id: 'other', code: 'OTHER', name: '冰白纸' };

it('彩印打样的纸张缺货后，改覆膜和叠加烫金都不更换纸张', async () => {
  render();
  await page.getByRole('button', { name: '打样', exact: true }).click();
  await page.getByRole('group', { name: '工艺类型' }).getByRole('button', { name: '彩印', exact: true }).click();
  await expect.poll(() => storedProofItem()?.paperType).toBe('200g铜版纸');
  const original = storedProofItem();
  reopen({
    ...options,
    products: [...options.products, { ...options.products[2]!, id: 'color-other', paperType: '160g冰白纸', paperMaterialId: 'other', weight: 160 }],
    papers: [...options.papers.map((paper) => paper.id === 'coated' ? { ...paper, outOfStock: true } : paper), alternativePaper],
  });
  const papers = page.getByRole('group', { name: '纸张材质' });
  await expect.element(papers.getByRole('button', { name: '冰白珠光纸', exact: true })).toBeEnabled();
  const finishing = page.getByRole('group', { name: '覆膜' }).getByRole('button', { name: '触感膜', exact: true });
  await finishing.click();
  await expect.poll(() => storedProofItem()?.lamination).toBe(OrderLamination.SOFT_TOUCH);
  expect(storedProofItem()).toEqual({ ...original, lamination: OrderLamination.SOFT_TOUCH });
  await expect.element(finishing).toHaveAttribute('aria-pressed', 'true');
  await page.getByRole('group', { name: '叠加烫金' }).getByRole('button', { name: '局部烫金', exact: true }).click();
  await expect.poll(() => storedProofItem()?.hasLocalFoil).toBe(true);
  expect(storedProofItem()).toMatchObject({ paperType: '200g铜版纸', paperWeightGsm: 200, lamination: OrderLamination.SOFT_TOUCH });
  await expect.element(papers).toHaveAccessibleDescription('铜版纸 200g 已停用或缺货，请重新选择纸张');
});

it('打样草稿的纸张和烫金颜色停用后改回普通单，重选之前不报价也不能新建工单', async () => {
  render();
  await page.getByRole('button', { name: '打样', exact: true }).click();
  await expect.poll(() => storedProofItem()?.paperType).toBe('160g珠光艳闪');
  reopen({
    ...options,
    products: options.products.map((product) => product.id === null
      ? { ...product, selectionKey: 'blank:other:large', paperType: '160g冰白纸', paperMaterialId: 'other' } : product),
    papers: [options.papers[1]!, alternativePaper],
    foilColors: options.foilColors.slice(1),
  });
  const issue = '艳红珠光纸 160g 已停用或缺货，请重新选择纸张';
  const notice = page.getByRole('status', { name: issue, exact: true });
  await expect.element(notice).toHaveTextContent('共 2 项需要重选');
  await expect.element(page.getByRole('group', { name: '烫金颜色', exact: true }))
    .toHaveAccessibleDescription('烫金颜色「亚金」已停用或不可选，请重新选择');
  await page.getByRole('group', { name: '工单类型' }).getByRole('button', { name: '局部烫金', exact: true }).click();
  const create = page.getByRole('button', { name: '按此款式新建工单', exact: true });
  await expect.element(create).toBeDisabled();
  await expect.element(page.getByRole('complementary').getByText(issue)).toBeVisible();
  const front = page.getByRole('group', { name: '正面烫金颜色', exact: true });
  await front.getByRole('button', { name: '红金', exact: true }).click();
  await front.getByRole('button', { name: '移除第 1 色 亚金', exact: true }).click();
  await expect.element(notice).not.toHaveTextContent('需要重选。');
  expect(mocks.quote).not.toHaveBeenCalled();
  const replacement = page.getByRole('group', { name: '纸张材质' }).getByRole('button', { name: '冰白珠光纸', exact: true });
  await notice.getByRole('button', { name: '重新选择', exact: true }).click();
  await expect.element(replacement).toHaveFocus();
  await replacement.click();
  await expect.element(notice).not.toBeInTheDocument();
  await expect.poll(() => mocks.quote.mock.calls.at(-1)?.[0].item)
    .toMatchObject({ paperType: '160g冰白纸', paperWeightGsm: 160, frontFoilColors: ['红色'] });
  await expect.element(create).toBeEnabled();
});

it('also supports reduced-motion without making it the normal-animation test prerequisite', async () => {
  await commands.setReducedMotion(true);
  await page.viewport(393, 852);
  render();
  await page.getByRole('button', { name: '话术应对', exact: true }).click();
  await waitForStableLayout(host);
  geometry(393);
  await expect.element(page.getByText('17 个应对场景')).toBeVisible();
});

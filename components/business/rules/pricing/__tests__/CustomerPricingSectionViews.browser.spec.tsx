import type { ComponentProps } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { commands, page } from 'vitest/browser';
import '@/app/globals.css';
// Link is a framework boundary; Vite does not inject Next's process definitions.
vi.mock('next/link', () => ({
  default: ({ prefetch, ...props }: ComponentProps<'a'> & { prefetch?: boolean }) => {
    void prefetch;
    return <a {...props} />;
  },
  useLinkStatus: () => ({ pending: false }),
}));

import {
  CustomerAddsPricingSectionView,
  CustomerBlankPricingSectionView,
  CustomerMachinePricingSectionView,
  CustomerPrintPricingSectionView,
  CustomerShipPricingSectionView,
  CustomerTiersPricingSectionView,
} from '../CustomerPricingSectionViews';

function pricingView(value: number) {
  return (
    <CustomerBlankPricingSectionView
      columns={[{ key: 'middle', label: '中号封' }]}
      rows={[
        {
          key: 'pearl-160',
          paperName: '珠光艳闪',
          weight: 160,
          cells: [
            {
              id: 'stable-price-field',
              columnKey: 'middle',
              value,
              editable: true,
            },
          ],
        },
      ]}
    />
  );
}

async function settleEffects() {
  await new Promise<void>((resolve) => {
    requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
  });
}

it('价格快照更新后显示新值且不触发 Base UI 非受控告警', async () => {
  const messages: string[] = [];
  const errorSpy = vi.spyOn(console, 'error').mockImplementation((...args) => {
    messages.push(args.map(String).join(' '));
  });
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);

  try {
    flushSync(() => root.render(pricingView(0.12)));
    await settleEffects();

    flushSync(() => root.render(pricingView(0.13)));
    await settleEffects();

    const input = host.querySelector<HTMLInputElement>(
      '[aria-label="珠光艳闪160g中号封单价"]',
    );

    expect(input?.value).toBe('0.13');
    expect(
      messages.filter((message) =>
        message.includes(
          'changing the default value state of an uncontrolled FieldControl',
        ),
      ),
    ).toEqual([]);
  } finally {
    flushSync(() => root.unmount());
    host.remove();
    errorSpy.mockRestore();
  }
});


for (const editable of [false, true]) {
  for (const dark of [false, true]) {
    for (const [width, height] of [[375, 667], [393, 852], [768, 1024], [1024, 768], [1280, 800], [1920, 1080]]) {
      it(`tier columns ${editable ? 'editing' : 'readonly'} ${dark ? 'dark' : 'light'} ${width}`, async () => {
        await page.viewport(width!, height!);
        document.documentElement.lang = 'zh-CN';
        document.documentElement.classList.toggle('dark', dark);
        const host = document.createElement('div');
        host.dataset.testid = 'tier-columns';
        host.className = 'p-4';
        host.style.width = `${width! >= 1024 ? width! - 256 : width!}px`;
        document.body.append(host);
        const root = createRoot(host);
        try {
          flushSync(() => root.render(<CustomerTiersPricingSectionView rows={[
            { key: 'q1000', name: '1千档', maxQuantity: { id: 'quantity', value: 1999, editable },
              middlePrice: { id: 'middle', value: '0.31', editable },
              largePrice: { id: 'large', value: '0.325', editable } },
          ]} />));
          await settleEffects();
          const headers = [...host.querySelectorAll<HTMLElement>('[role="columnheader"]')];
          expect(headers.map(header => header.textContent)).toEqual([
            '档位', '数量范围', '数量上界（含）', '中号组单价', '大号组单价',
          ]);
          const cells = [...host.querySelectorAll<HTMLElement>('[role="cell"]')];
          expect(cells).toHaveLength(headers.length);
          for (const index of [3, 4]) {
            const header = headers[index]!.getBoundingClientRect();
            const cell = cells[index]!.getBoundingClientRect();
            const price = cells[index]!.querySelector<HTMLElement>('[data-price-label], input')!;
            expect(cell.left).toBeCloseTo(header.left, 1);
            expect(cell.width).toBeCloseTo(header.width, 1);
            expect(price.getBoundingClientRect().width).toBeCloseTo(cell.width, 1);
          }
          expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width!);
          expect(await commands.checkShellAccessibility('[data-testid="tier-columns"]')).toEqual([]);
        } finally {
          flushSync(() => root.unmount());
          host.remove();
          document.documentElement.classList.remove('dark');
        }
      });
    }
  }
}

const editableField = (id: string) => ({ id, value: '1', editable: true });

it.each([
  ['机烫', ['rate', 'flat'], <CustomerMachinePricingSectionView key="machine" rate={editableField('rate')}
    flatFee={editableField('flat')} jumpQuantity={editableField('jump')} plateFee={editableField('plate')} />],
  ['专版加价', ['paper', 'setup'], <CustomerAddsPricingSectionView key="adds"
    paperAdjustments={[{ key: 'paper', label: '莱尼纹', unit: '元/个', value: editableField('paper') }]}
    craftAdjustments={[{ key: 'setup', label: '调版费', unit: '元', value: editableField('setup') }]} />],
  ['彩印', ['print', 'foil'], <CustomerPrintPricingSectionView key="print" columns={[{ key: 'q100', label: '100' }]}
    rows={[{ key: 'coated', label: '铜版', cells: [{ ...editableField('print'), columnKey: 'q100' }] }]}
    foilCells={[{ ...editableField('foil'), columnKey: 'q100' }]} />],
  ['发货', ['bag', 'mixed', 'box', 'carton', 'segment', 'first', 'increment'], <CustomerShipPricingSectionView key="ship"
    box={[{ label: '空盒', field: editableField('box') }]}
    bag={{ normalFee: editableField('bag'), mixedFee: editableField('mixed') }}
    carton={{
      tiers: [{ key: 'tier', maxQuantity: editableField('upper'), fee: editableField('carton') }],
      segmentLength: editableField('length'), segmentFee: editableField('segment'),
    }}
    shipping={{
      unitWeights: [], maxQuantity: editableField('max'),
      zones: [{ key: 'a', name: 'A', provinces: ['广东'], firstWeightFee: editableField('first'),
        incrementFee: editableField('increment'), incrementKilograms: 1 }],
    }} />],
])('%s金额输入接受四位小数并拒绝更多位数', async (_section, amountIds, view) => {
  const host = document.createElement('form');
  document.body.append(host);
  const root = createRoot(host);
  try {
    flushSync(() => root.render(view));
    await settleEffects();
    for (const id of amountIds) {
      const input = host.querySelector<HTMLInputElement>(`input#${id}`)!;
      for (const [value, accepted] of [['2.85', true], ['130.0512', true], ['0.03125', false]] as const) {
        input.value = value;
        expect(input.checkValidity(), `${id} ${value}`).toBe(accepted);
      }
    }
  } finally {
    flushSync(() => root.unmount());
    host.remove();
  }
});

it.each([375, 1280, 1920])('彩印调价输入框完整显示带小数的总价 %i', async (width) => {
  await page.viewport(width, 800);
  const host = document.createElement('div');
  host.style.width = `${width >= 1024 ? width - 304 : width - 32}px`;
  document.body.append(host);
  const root = createRoot(host);
  const values = ['1520', '130.05', '1520.05', '130.0512', '1520.0512'];
  const columns = Array.from({ length: 13 }, (_, index) => ({ key: `q${index}`, label: `${index}` }));
  const cells = columns.map(({ key }, index) => ({
    id: `print-${index}`, columnKey: key, value: values[index % values.length]!, editable: true,
  }));
  try {
    flushSync(() => root.render(<CustomerPrintPricingSectionView columns={columns}
      rows={[{ key: 'coated', label: '铜版200g 大号', cells }]}
      foilCells={cells.map((cell) => ({ ...cell, id: `foil-${cell.id}` }))} />));
    await settleEffects();
    const inputs = [...host.querySelectorAll<HTMLInputElement>('input[type="number"]')];
    expect(inputs).toHaveLength(26);
    for (const input of inputs) {
      expect(input.scrollWidth, input.value).toBeLessThanOrEqual(input.clientWidth);
    }
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);
  } finally {
    flushSync(() => root.unmount());
    host.remove();
  }
});

it.each([
  ['调价时', true],
  ['只查看时', false],
])('彩印人工核价档%s显示说明，不提供输入框，文字完整', async (_label, editable) => {
  await page.viewport(1280, 800);
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const columns = Array.from({ length: 13 }, (_, index) => ({ key: `q${index}`, label: `${index}` }));
  const cells = columns.map(({ key }, index) => ({ id: `print-${index}`, columnKey: key, value: '320', editable }));
  try {
    flushSync(() => root.render(<CustomerPrintPricingSectionView columns={columns}
      rows={[{ key: 'ice', label: '冰白160g 中号', cells: [
        ...cells.slice(0, 12),
        { id: 'manual', columnKey: 'q12', value: null, editable: false, emptyLabel: '人工核价' },
      ] }]}
      foilCells={[]} />));
    await settleEffects();
    expect(host.querySelectorAll('input')).toHaveLength(editable ? 12 : 0);
    const manual = host.querySelector<HTMLElement>('#manual')!;
    expect(manual.textContent).toBe('人工核价');
    expect(manual.dataset.priceLabel).toBe('冰白160g 中号12档整单总价');
    expect(manual.scrollWidth).toBeLessThanOrEqual(manual.clientWidth);
    expect(manual.getBoundingClientRect().height).toBe(32);
    const text = document.createRange();
    text.selectNodeContents(manual);
    expect(text.getClientRects()).toHaveLength(1);
  } finally {
    flushSync(() => root.unmount());
    host.remove();
  }
});

it('专版单价允许服务端支持的四位小数且拒绝额外精度', async () => {
  const host = document.createElement('form');
  document.body.append(host);
  const root = createRoot(host);
  try {
    flushSync(() => root.render(<CustomerTiersPricingSectionView rows={[
      { key: 'q1000', name: '1千档', maxQuantity: { id: 'limit', value: 1999 },
        middlePrice: { id: 'mid-precision', value: '0.31', editable: true },
        largePrice: { id: 'large-precision', value: '0.325', editable: true } },
    ]} />));
    await settleEffects();
    for (const input of host.querySelectorAll<HTMLInputElement>('input[type="number"]')) {
      for (const value of ['0.326', '0.3251']) {
        input.value = value;
        expect(input.validity.stepMismatch, value).toBe(false);
        expect(input.checkValidity(), value).toBe(true);
      }
      input.value = '0.32511';
      expect(input.validity.stepMismatch).toBe(true);
    }
  } finally {
    flushSync(() => root.unmount());
    host.remove();
  }
});

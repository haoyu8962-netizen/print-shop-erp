import type { ComponentProps } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { OrderCreateFeeDetails } from '../OrderCreateFeeDetails';
import { partlyKnownAmount, shippingFeesByAddress } from '../order-create-known-fees';

const fees: ComponentProps<typeof OrderCreateFeeDetails> = {
  quoteItems: [{ key: 'style-1', label: '局部烫金', status: 'complete', amount: '170.00', components: [] }],
  packaging: { status: 'complete', amount: '10.00' },
  logistics: { status: 'complete', shippingAmount: '10.30', packagingAmount: '3.00', totalAmount: '13.30' },
  usesExternalSalesPricing: true,
};

describe('建单复核的费用明细', () => {
  it('没有整单费用时不显示该行', () => {
    expect(renderToStaticMarkup(<OrderCreateFeeDetails {...fees} />)).not.toContain('整单费用与减免');
  });

  it('部分地址或包装组待核时显示已核出的金额，并逐个地址列出运费', () => {
    const line = (shipmentKey: string, province: string, amount: string | null) => ({
      shipmentKey, shipping: { complete: amount !== null, waived: false, amount,
        basis: { province, billableWeightKg: amount === null ? null : '3' } },
    });
    const shipments = [line('1', '广东', '5.80'), line('2', '香港', null), line('3', '浙江', '6.20')];
    const shipping = shippingFeesByAddress({ shipments } as unknown as Parameters<typeof shippingFeesByAddress>[0]);
    expect(shipping.knownShippingAmount).toBe('12.00');
    const html = renderToStaticMarkup(<OrderCreateFeeDetails {...fees}
      packaging={{ status: 'incomplete', amount: null, knownAmount: partlyKnownAmount(['10.00', null]) }}
      logistics={{ status: 'incomplete', shippingAmount: null, packagingAmount: '3.00', totalAmount: null, ...shipping }} />);
    expect(html).toContain('包装费（另有待核金额）');
    expect(html).toContain('快递费（另有待核金额）');
    expect(html).toContain('¥ 12.00');
    expect(html).toContain('地址 1 · 广东 · 3kg');
    expect(html).toContain('地址 2 · 香港<');
    expect(html.match(/待工厂核价/g)).toHaveLength(1);
  });

  it('只有一个地址、全部到付、全部已核或全部待核时，不显示部分金额', () => {
    const quote = (lines: { amount: string | null; waived?: boolean }[]) => shippingFeesByAddress({
      shipments: lines.map((line, index) => ({ shipmentKey: String(index + 1),
        shipping: { complete: line.amount !== null, waived: false, ...line, basis: { province: null } } })),
    } as unknown as Parameters<typeof shippingFeesByAddress>[0]);
    expect(quote([{ amount: '5.80' }])).toEqual({ addresses: [], knownShippingAmount: null });
    expect(quote([{ amount: '0.00', waived: true }, { amount: '0.00', waived: true }])).toEqual({ addresses: [], knownShippingAmount: null });
    expect(quote([{ amount: '5.80' }, { amount: '6.20' }]).knownShippingAmount).toBeNull();
    const pending = quote([{ amount: null }, { amount: null }]);
    expect(pending.knownShippingAmount).toBeNull();
    expect(pending.addresses?.map(({ label, status }) => [label, status])).toEqual([
      ['地址 1 · 省份待确认', 'missing'], ['地址 2 · 省份待确认', 'missing'],
    ]);
    expect(shippingFeesByAddress(undefined)).toEqual({ addresses: [], knownShippingAmount: null });
  });

  it.each([
    [{ amount: '30.00', pending: false }, '整单费用与减免<', '¥ 30.00'],
    [{ amount: '-20.00', pending: false }, '整单费用与减免<', '¥ -20.00'],
    [{ amount: '0.00', pending: true }, '整单费用与减免（另有待核金额）', '¥ 0.00'],
  ])('显示管理员添加的整单费用 %j', (otherCharges, label, amount) => {
    const html = renderToStaticMarkup(<OrderCreateFeeDetails {...fees} otherCharges={otherCharges} />);
    expect(html).toContain(label);
    expect(html).toContain(amount);
  });
});

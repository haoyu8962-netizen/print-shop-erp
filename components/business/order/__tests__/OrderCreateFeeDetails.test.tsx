import type { ComponentProps } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { OrderCreateFeeDetails } from '../OrderCreateFeeDetails';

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

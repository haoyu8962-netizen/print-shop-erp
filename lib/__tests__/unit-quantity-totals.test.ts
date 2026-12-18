import { describe, expect, it } from 'vitest';
import { sumQuantitiesByUnit, unitQuantityText } from '../unit-quantity-totals';

describe('sumQuantitiesByUnit', () => {
  it('同单位相加、不同单位分开，跳过 0，按单位名称排序', () => {
    const totals = sumQuantitiesByUnit([
      { unit: '箱', quantity: '1' },
      { unit: '个', quantity: '0.1' },
      { unit: ' 个 ', quantity: '0.2' },
      { unit: '卷', quantity: 0 },
    ]);
    expect(totals).toEqual([
      { unit: '个', quantity: '0.30' },
      { unit: '箱', quantity: '1.00' },
    ]);
  });

  it('超出浮点精度的数量仍按分精确相加', () => {
    expect(sumQuantitiesByUnit([
      { unit: '张', quantity: '9999999999.99' },
      { unit: '张', quantity: '0.01' },
    ])).toEqual([{ unit: '张', quantity: '10000000000.00' }]);
  });
});

describe('unitQuantityText', () => {
  it('没有数量时显示 0，有数量时逐个单位列出', () => {
    expect(unitQuantityText([])).toBe('0');
    expect(unitQuantityText([{ unit: '个', quantity: '3.00' }, { unit: '箱', quantity: '1.00' }])).toBe('3.00 个、1.00 箱');
    expect(unitQuantityText([{ unit: '', quantity: '2.00' }])).toBe('2.00');
  });
});

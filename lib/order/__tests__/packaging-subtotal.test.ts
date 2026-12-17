import { describe, expect, it } from 'vitest';
import { draftPackagingGroupSubtotal, packagingGroupSubtotal } from '../packaging-subtotal';

describe('packaging group subtotal', () => {
  it('分货后 14 盒按新单价计算，与原 13 盒的小计不同', () => {
    expect(draftPackagingGroupSubtotal('3.0000', 14)).toBe('42.00');
    expect(draftPackagingGroupSubtotal('2.3', 14)).toBe('32.20');
    expect(packagingGroupSubtotal('2.3000', 13).toFixed(2)).toBe('29.90');
  });

  it('按分四舍五入，与保存规则一致', () => {
    expect(draftPackagingGroupSubtotal('0.0125', 1)).toBe('0.01');
    expect(draftPackagingGroupSubtotal('0.0125', 2)).toBe('0.03');
    expect(draftPackagingGroupSubtotal('0', 0)).toBe('0.00');
  });

  it.each(['', '  ', 'abc', '-1', '3.00005', '1000000', 'Infinity'])('单价 %j 不能保存时不给出小计', (value) => {
    expect(draftPackagingGroupSubtotal(value, 14)).toBeNull();
  });
});

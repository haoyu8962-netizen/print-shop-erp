import { describe, expect, it } from 'vitest';
import { linkedOrderNo, orderLinkPath, returnPathWithLegacyOrderHash } from '../order-link';

describe('工单地址', () => {
  it('工单号放在查询参数里并编码', () => {
    expect(orderLinkPath('GD 260902/001')).toBe('/orders?wo=GD%20260902%2F001');
  });

  it('只接受非空且不过长的工单号', () => {
    expect(linkedOrderNo(' GD-1 ')).toBe('GD-1');
    expect(linkedOrderNo(['GD-2', 'GD-3'])).toBe('GD-2');
    expect(linkedOrderNo('  ')).toBeNull();
    expect(linkedOrderNo(undefined)).toBeNull();
    expect(linkedOrderNo('G'.repeat(129))).toBeNull();
  });

  it('登录前打开旧的片段地址时，把工单号并入返回地址', () => {
    expect(returnPathWithLegacyOrderHash('/orders', '#wo=GD%20001')).toBe('/orders?wo=GD%20001');
    expect(returnPathWithLegacyOrderHash('/orders', '')).toBe('/orders');
    expect(returnPathWithLegacyOrderHash('/orders', '#section')).toBe('/orders');
    expect(returnPathWithLegacyOrderHash('/owner', '#wo=GD-1')).toBe('/owner');
    expect(returnPathWithLegacyOrderHash('/orders?wo=GD-2', '#wo=GD-1')).toBe('/orders?wo=GD-2');
  });
});

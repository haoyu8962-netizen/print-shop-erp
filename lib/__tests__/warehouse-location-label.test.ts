import { describe, expect, it } from 'vitest';
import { selectedLocationLabel, warehouseLocationLabel } from '../warehouse-location-label';

const option = (code: string, isDefault = false) => ({
  id: `location-${code}`, warehouseId: 'warehouse-1', warehouseCode: 'WH01', warehouseName: '主仓', code, name: '同名货架', isDefault,
});

describe('库位显示名称', () => {
  it('重名库位带编码后各不相同，默认库位另外标明', () => {
    expect(warehouseLocationLabel(option('SHELF-A', true))).toBe('WH01 · 主仓 / SHELF-A · 同名货架（默认）');
    expect(warehouseLocationLabel(option('SHELF-B'))).toBe('WH01 · 主仓 / SHELF-B · 同名货架');
  });

  it('核对时显示所选库位，留空显示默认库位', () => {
    const options = [option('SHELF-A', true), option('SHELF-B')];
    expect(selectedLocationLabel('location-SHELF-B', options)).toBe('WH01 · 主仓 / SHELF-B · 同名货架');
    expect(selectedLocationLabel('', options)).toBe('WH01 · 主仓 / SHELF-A · 同名货架（默认）');
    expect(selectedLocationLabel('', [option('SHELF-B')])).toBe('系统默认库位');
  });
});

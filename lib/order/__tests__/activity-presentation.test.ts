import { describe, expect, it } from 'vitest';
import { presentActivityChanges } from '../activity-presentation';

describe('activity presentation', () => {
  it('suppresses precise equal amounts without suppressing cleared or changed money', () => {
    const result = presentActivityChanges({
      totalAmount: { before: '466.320', after: '466.32' },
      confirmedFee: { before: '454.32', after: '466.32' },
      quotedFee: { before: '454.32', after: '454.3200' },
      settledFee: { before: '100.00', after: null },
      priceRevision: { before: 2, after: 3 },
    });
    expect(result.primary).toEqual([{ field: 'confirmedFee', label: '确认金额', before: '¥ 454.32', after: '¥ 466.32' }]);
    expect(result.details.map(row => row.field)).toEqual(['settledFee', 'priceRevision']);
    expect(result.details[0]?.after).toBe('已清空');
    expect(result.unavailable).toBe(false);
  });
  it('never determines equality from rounded display strings', () => {
    expect(presentActivityChanges({ totalAmount: { before: '1.001', after: '1.002' } }).primary).toHaveLength(1);
  });
  it('keeps unknown history visible as an unavailable detail without exposing raw objects', () => {
    const result = presentActivityChanges({ secret: { before: { token: 'private' }, after: { token: 'other' } }, status: { before: 'DRAFT', after: 'SUBMITTED' } });
    expect(result.unavailable).toBe(true);
    expect(JSON.stringify(result)).not.toContain('private');
    expect(result.primary[0]?.after).toBe('已提交');
  });
  it('omits unchanged scalar values and internal references, preserving removals', () => {
    const result = presentActivityChanges({ quotedPricingRevisionId: { before: 'secret-id', after: 'new-id' }, priceRevision: { before: 3, after: 3 }, remark: { before: '原备注', after: null } });
    expect(result.details).toEqual([{ field: 'remark', label: '工单备注', before: '原备注', after: '已清空' }]);
    expect(result.unavailable).toBe(false);
  });
  const stored = { id: 'shipment-secret', sequence: 2, status: 'PLANNED', receiverName: '李四', receiverPhone: '13900139000', receiverAddress: '广州市测试路2号', expressCode: null, destinationProvince: '广东' };
  it('逐个地址列出收件信息的实际变化，不显示内部编号', () => {
    const result = presentActivityChanges({ shipments: [
      { sequence: 2, before: stored, after: { receiverName: '王五', receiverPhone: '13900139000', receiverAddress: '广州市测试路2号', expressCode: 'G2' } },
      { sequence: 3, before: { ...stored, sequence: 3 }, after: { receiverName: '李四', receiverPhone: null, receiverAddress: '广州市测试路2号', expressCode: null } },
    ] });
    expect(result).toEqual({ primary: [], unavailable: false, details: [
      { field: 'shipments.2.receiverName', label: '地址 2 收货人', before: '李四', after: '王五' },
      { field: 'shipments.2.expressCode', label: '地址 2 快递代码', before: '未记录', after: 'G2' },
      { field: 'shipments.3.receiverPhone', label: '地址 3 收货电话', before: '13900139000', after: '已清空' },
    ] });
    expect(JSON.stringify(result)).not.toContain('secret');
  });
  it('主地址同时写入工单字段时只列一次', () => {
    const after = { receiverName: '王五', receiverPhone: '13900139000', receiverAddress: '广州市测试路2号', expressCode: null };
    expect(presentActivityChanges({ receiverName: { before: '李四', after: '王五' }, shipments: [{ sequence: 1, before: { ...stored, sequence: 1 }, after }] })).toEqual({
      primary: [], unavailable: false, details: [{ field: 'receiverName', label: '收货人', before: '李四', after: '王五' }],
    });
    // 历史数据中工单字段与主地址不一致时，各自的变化都保留。
    expect(presentActivityChanges({ receiverName: { before: '旧名', after: '王五' }, shipments: [{ sequence: 1, before: { ...stored, sequence: 1 }, after }] }).details.map((row) => [row.label, row.before])).toEqual([['收货人', '旧名'], ['地址 1 收货人', '李四']]);
  });
  it('添加地址时列出新地址的收件信息和分货数量', () => {
    expect(presentActivityChanges({ totalAmount: { before: '130.00', after: '150.00' }, packaging: [], shipments: [
      { sequence: 2, before: null, after: { receiverName: '李四', receiverPhone: '13900139000', receiverAddress: '广州市测试路2号', lines: [{ orderItemId: 'item-secret', quantity: 300 }, { orderItemId: 'item-other', quantity: 100 }] } },
    ] })).toMatchObject({ unavailable: false, details: [
      { label: '地址 2 收货人', before: '未记录', after: '李四' },
      { label: '地址 2 收货电话', after: '13900139000' },
      { label: '地址 2 收货地址', after: '广州市测试路2号' },
      { label: '地址 2 分货数量', before: '未记录', after: '400' },
    ] });
  });
  it.each([
    ['地址记录不是列表', { shipments: 'broken' }],
    ['地址记录为空', { shipments: [] }],
    ['缺少序号', { shipments: [{ before: stored, after: { receiverName: '王五' } }] }],
    ['缺少更正后的内容', { shipments: [{ sequence: 2, before: stored }] }],
    ['含有无法识别的字段', { shipments: [{ sequence: 2, before: stored, after: { unknown: 'private' } }] }],
    ['字段内容不是文字', { shipments: [{ sequence: 2, before: stored, after: { receiverName: { token: 'private' } } }] }],
    ['分货数量不完整', { shipments: [{ sequence: 2, before: null, after: { lines: [{ quantity: 'private' }] } }] }],
    ['其他逐项变更列表', { crafts: [{ itemId: 'private', before: null, after: 'HOT' }] }],
  ])('%s时提示详情无法展示，不显示原始内容', (_name, raw) => {
    const result = presentActivityChanges(raw);
    expect(result).toEqual({ primary: [], details: [], unavailable: true });
  });
  it('保留能识别的地址变化，同时提示其余内容无法展示', () => {
    const result = presentActivityChanges({ shipments: [{ sequence: 2, before: stored, after: { receiverName: '王五' } }, { sequence: 3 }] });
    expect(result.details.map((row) => row.label)).toEqual(['地址 2 收货人']);
    expect(result.unavailable).toBe(true);
  });
  it('操作附带的核对依据不算变更，不提示无法展示', () => {
    expect(presentActivityChanges({ jobId: 'job', version: 2, assignments: [{ task: '烫金', workerId: 'worker' }] })).toEqual({ primary: [], details: [], unavailable: false });
  });
  it('handles absent, invalid and malformed amounts', () => {
    expect(presentActivityChanges(null)).toEqual({ primary: [], details: [], unavailable: false });
    expect(presentActivityChanges({ totalAmount: { before: 'invalid', after: '1' } }).unavailable).toBe(true);
    expect(presentActivityChanges({ totalAmount: { before: 'invalid', after: 'invalid' } }).unavailable).toBe(true);
  });
});

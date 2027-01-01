import { describe, expect, it } from 'vitest';
import type { FieldErrors } from 'react-hook-form';
import type { CreateOrderInput } from '@/lib/auth/schemas';
import { extraShipmentIssues } from '../extra-shipment-issues';

type Errors = FieldErrors<CreateOrderInput>['additionalShipments'];
const error = (message: string) => ({ type: 'custom', message });

describe('额外地址校验结果', () => {
  it('没有错误或没有额外地址时为空', () => {
    expect(extraShipmentIssues(undefined, 2)).toEqual([]);
    expect(extraShipmentIssues([] as unknown as Errors, 0)).toEqual([]);
  });

  it('逐个地址列出联系信息和数量错误，指向对应输入框', () => {
    const quantities: unknown[] = [];
    quantities[1] = error('分配数量必须是非负整数');
    const errors: unknown[] = [];
    errors[1] = {
      receiverPhone: error('收货电话过长（最多 32 个字符）'),
      receiverAddress: error('请填写收货地址'),
      itemQuantities: quantities,
    };
    expect(extraShipmentIssues(errors as unknown as Errors, 2)).toEqual([
      { fieldId: 'additionalShipments.1.receiverPhone', message: '收货电话过长（最多 32 个字符）', summary: '地址 3：收货电话过长（最多 32 个字符）' },
      { fieldId: 'additionalShipments.1.receiverAddress', message: '请填写收货地址', summary: '地址 3：请填写收货地址' },
      { fieldId: 'additionalShipments.1.itemQuantities.1', message: '款式 #2 的分配数量必须是非负整数', summary: '地址 3：款式 #2 的分配数量必须是非负整数' },
    ]);
  });

  it('图号不连续时按图号指出款式，输入框位置不变', () => {
    const quantities: unknown[] = [];
    quantities[1] = error('分配数量必须是非负整数');
    expect(extraShipmentIssues([{ itemQuantities: quantities }] as unknown as Errors, 1, [{ fig: 1 }, { fig: 3 }])).toEqual([
      { fieldId: 'additionalShipments.0.itemQuantities.1', message: '款式 #3 的分配数量必须是非负整数', summary: '地址 2：款式 #3 的分配数量必须是非负整数' },
    ]);
  });

  it('针对整个地址或全部地址的错误指向首个分配数量', () => {
    const first = Object.assign([], { root: error('额外地址至少要分配一个款式的数量') });
    const errors = Object.assign([{ itemQuantities: first }], { root: error('主地址至少要保留一个款式的发货数量') });
    expect(extraShipmentIssues(errors as unknown as Errors, 1)).toEqual([
      { fieldId: 'additionalShipments.0.itemQuantities.0', message: '额外地址至少要分配一个款式的数量', summary: '地址 2：额外地址至少要分配一个款式的数量' },
      { fieldId: 'additionalShipments.0.itemQuantities.0', message: '主地址至少要保留一个款式的发货数量', summary: '主地址至少要保留一个款式的发货数量' },
    ]);
  });
});

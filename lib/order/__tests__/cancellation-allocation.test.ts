import Decimal from 'decimal.js';
import { describe, expect, it } from 'vitest';
import { resolveCancellationAllocation, scannedMinimumByItem } from '../cancellation-allocation';

const items = [
  { id: 'a', sequence: 1, fig: 1, name: 'A 款', quantity: 500 },
  { id: 'b', sequence: 2, fig: 2, name: 'B 款', quantity: 496 },
];
const counted = (a: number, b: number) => [{ orderItemId: 'a', producedQty: a }, { orderItemId: 'b', producedQty: b }];
const minimums = (values: Record<string, number>) => new Map(Object.entries(values).map(([id, qty]) => [id, new Decimal(qty)]));

describe('取消结算逐款已产数量', () => {
  it('只有合计时按计划推算，管理员填写后按填写数量', () => {
    expect(resolveCancellationAllocation({ items, minimums: new Map(), producedQty: 490 })).toEqual({ allocation: counted(246, 244), basis: 'ESTIMATED' });
    expect(resolveCancellationAllocation({ items, minimums: new Map(), producedQty: 490, producedItems: counted(245, 245).reverse() }))
      .toEqual({ allocation: counted(245, 245), basis: 'COUNTED' });
  });

  it.each([
    ['未生产', new Map(), 0, counted(0, 0)],
    ['全部完成', new Map(), 996, counted(500, 496)],
    ['各款均已核定', minimums({ a: 300, b: 100 }), 400, counted(300, 100)],
    ['剩余数量只能归到一款', minimums({ a: 500 }), 600, counted(500, 100)],
  ])('%s时逐款数量已经确定', (_name, minimum, producedQty, allocation) => {
    expect(resolveCancellationAllocation({ items, minimums: minimum, producedQty })).toEqual({ allocation, basis: 'RECORDED' });
    expect(resolveCancellationAllocation({ items, minimums: minimum, producedQty, producedItems: allocation })).toEqual({ allocation, basis: 'RECORDED' });
  });

  it('同一款重复填写、低于已核定数量或合计不一致时拒绝', () => {
    const resolve = (producedItems: ReturnType<typeof counted>) => () => resolveCancellationAllocation({ items, minimums: minimums({ a: 200 }), producedQty: 490, producedItems });
    expect(resolve([...counted(245, 245), { orderItemId: 'a', producedQty: 245 }])).toThrow('请填写每一款的已产数量');
    expect(resolve(counted(199, 291))).toThrow('第 1 款“A 款”的已产数量须在 200–500 个之间');
    expect(resolve(counted(245.5, 244.5))).toThrow('第 1 款“A 款”的已产数量须在 200–500 个之间');
    expect(resolve(counted(245, 246))).toThrow('逐款已产数量合计 491 个，须与已产数量 490 个一致');
    expect(() => resolveCancellationAllocation({ items, minimums: minimums({ a: 501 }), producedQty: 600 })).toThrow('历史实际生产超出当前款式数量');
    expect(() => resolveCancellationAllocation({ items, minimums: minimums({ a: 200 }), producedQty: 100 })).toThrow('已产数量少于已核定的实际生产');
  });
});

describe('旧扫码工单的逐款进度', () => {
  const operation = (id: string, orderItemIds: Array<string | null>, extra = {}) => ({ id, workOrderVersion: 2, operationType: 'PARTIAL', carriedWorkOrderProgressQty: null, sources: orderItemIds.map(orderItemId => ({ orderItemId })), ...extra });
  const progress = (operationId: string, workOrderProgressQuantity: string, workOrderVersion = 2) => ({ operationId, workOrderProgressQuantity, workOrderVersion });

  it('只含一款的加工工序按款累计，合并工序、包装和旧版本不归到单款', () => {
    const result = scannedMinimumByItem({ items, workOrderVersion: 2,
      operations: [operation('single', ['a'], { carriedWorkOrderProgressQty: '40' }), operation('lane2', ['a']), operation('merged', ['a', 'b']), operation('pack', ['b'], { operationType: 'PACKING' }), operation('old', ['b'], { workOrderVersion: 1 })],
      progress: [progress('single', '100'), progress('single', '60.5'), progress('single', '70', 1), progress('lane2', '120'), progress('merged', '300'), progress('pack', '90'), progress('old', '90')] });
    expect([...result].map(([id, qty]) => [id, qty.toNumber()])).toEqual([['a', 200]]);
  });

  it('进度超过当前款式数量时以当前数量为上限', () => {
    expect(scannedMinimumByItem({ items, workOrderVersion: 2, operations: [operation('single', ['b'])], progress: [progress('single', '600')] }).get('b')?.toNumber()).toBe(496);
  });
});

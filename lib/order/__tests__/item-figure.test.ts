import { describe, expect, it } from 'vitest';
import { describeWeightIssue, orderItemFigureLabels } from '../item-figure';

const item = (id: string, sequence: number, fig: number | null) => ({ id, sequence, fig, name: `款${id}` });

describe('提示中的款号', () => {
  it('与打印单图号一致，重复时加款名', () => {
    expect([...orderItemFigureLabels([item('a', 1, 1), item('b', 2, 3)]).values()]).toEqual(['1', '3']);
    expect([...orderItemFigureLabels([item('a', 1, null), item('b', 2, 1), item('c', 3, 9)]).values()])
      .toEqual(['1（款a）', '1（款b）', '9']);
  });

  it('物流估重说明中的内部标识换成款号，其他文字不变', () => {
    const labels = orderItemFigureLabels([item('cm1', 1, 1), item('cm2', 2, 3)]);
    expect(describeWeightIssue('发货记录 main·快递费：cm2的纸张克重（200g）没有物流单重配置，请人工确认', labels))
      .toBe('发货记录 main·快递费：第 3 款的纸张克重（200g）没有物流单重配置，请人工确认');
    expect(describeWeightIssue('cm1的产品结构未确定，物流重量需人工确认、cm2分配数量无效，物流重量需人工确认', labels))
      .toBe('第 1 款的产品结构未确定，物流重量需人工确认、第 3 款分配数量无效，物流重量需人工确认');
    expect(describeWeightIssue('cm9的产品结构未确定，物流重量需人工确认', labels)).toBe('cm9的产品结构未确定，物流重量需人工确认');
    expect(describeWeightIssue('缺少配送省份', labels)).toBe('缺少配送省份');
  });
});

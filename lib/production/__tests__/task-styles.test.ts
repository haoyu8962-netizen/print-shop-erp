import { expect, it } from 'vitest';
import { productionTaskStyles } from '../task-styles';

const items = [
  { id: 'a', name: '福字', quantity: 1000, frontFoilColors: ['亚金'], backFoilColors: [] },
  { id: 'b', name: '喜字', quantity: 2000, frontFoilColors: ['亚金'], backFoilColors: ['红金'] },
];
const orderItems = [{ id: 'b', sequence: 2, fig: 2 }, { id: 'a', sequence: 1, fig: 1 }];
const texts = (...args: Parameters<typeof productionTaskStyles>) => productionTaskStyles(...args).map(row => row.text);

it('局部烫金列出图号、款名、件数和正反面过版次数合计', () => {
  expect(texts({ lane: 'PARTIAL', items }, orderItems)).toEqual(['图 1 · 福字 · 计划 1000 个 · 过版 1 次', '图 2 · 喜字 · 计划 2000 个 · 过版 2 次']);
});

it('专版烫金和其他工艺不显示过版次数', () => {
  expect(texts({ lane: 'FULL', items: [items[1]] }, orderItems)).toEqual(['图 2 · 喜字 · 计划 2000 个']);
  expect(texts({ lane: 'CRAFT:emboss', items: [items[0]] }, orderItems)).toEqual(['图 1 · 福字 · 计划 1000 个']);
});

it('图号与打印单一致，款式没有图号时取序号', () => {
  expect(texts({ lane: 'FULL', items }, [{ id: 'a', sequence: 1, fig: 1 }, { id: 'b', sequence: 2, fig: 3 }]))
    .toEqual(['图 1 · 福字 · 计划 1000 个', '图 3 · 喜字 · 计划 2000 个']);
  expect(texts({ lane: 'FULL', items: [items[1]] }, [{ id: 'b', sequence: 2, fig: null }])).toEqual(['图 2 · 喜字 · 计划 2000 个']);
});

it('改版后只显示本次仍需生产的件数', () => {
  expect(texts({ lane: 'PARTIAL', items, productionQuantities: { a: '0', b: '310' } }, orderItems)).toEqual(['图 1 · 福字 · 本次无需生产 · 过版 1 次', '图 2 · 喜字 · 计划 310 个 · 过版 2 次']);
});

it('旧任务的款式已移除或资料不完整时，只显示已知内容', () => {
  expect(texts({ items: [{ id: 'gone', name: '旧款', quantity: 500 }] }, orderItems)).toEqual(['旧款 · 计划 500 个']);
  expect(texts(null, orderItems)).toEqual([]);
});

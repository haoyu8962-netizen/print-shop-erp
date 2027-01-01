import { expect, it } from 'vitest';
import { Prisma } from '@/generated/prisma/client';
import { workerItemPaperLabel, workerItemSpecificationLabel } from '../worker-item-facts';

const size = (specification: string | null, customSizeRequested: boolean, width: string | null, height: string | null) => ({
  specification, customSizeRequested,
  actualWidthMm: width === null ? null : new Prisma.Decimal(width), actualHeightMm: height === null ? null : new Prisma.Decimal(height),
});

it.each([
  ['与所选规格一致时只写规格', size('大号封 90×165mm', false, '90', '165'), '大号封 90×165mm'],
  ['改尺寸写实际宽高和原规格', size('大号封 90×165mm', true, '88.5', '170'), '改尺寸 88.5×170 毫米，原规格 大号封 90×165mm'],
  ['改尺寸没有宽高时提示待核定', size('大号封 90×165mm', true, null, null), '改尺寸待核定，原规格 大号封 90×165mm'],
  ['实际宽高与规格不同但没有标记改尺寸', size('大号封 90×165mm', false, '88', '170'), '88×170 毫米，规格 大号封 90×165mm'],
  ['只有实际宽高', size(null, false, '88', '170'), '88×170 毫米，规格 未填'],
  ['规格和宽高都没有', size(null, false, null, null), null],
])('师傅端规格：%s', (_name, item, expected) => {
  expect(workerItemSpecificationLabel(item)).toBe(expected);
});

it('师傅端纸张使用现行叫法，并补上单独保存的克重', () => {
  expect(workerItemPaperLabel({ paperType: '珠光艳闪', paperWeightGsm: 160 })).toBe('艳红珠光纸 160g');
  expect(workerItemPaperLabel({ paperType: '160g珠光暗红', paperWeightGsm: 160 })).toBe('160g暗红珠光纸');
  expect(workerItemPaperLabel({ paperType: null, paperWeightGsm: 160 })).toBeNull();
});

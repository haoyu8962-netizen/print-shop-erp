import { describe, expect, it, vi } from 'vitest';
import type { Prisma } from '@/generated/prisma/client';
import { findUnavailableFoilColorSummary, unavailableFoilColors } from '../foil-color-availability';

function catalog(...names: string[]) {
  const findMany = vi.fn().mockResolvedValue(names.map((name) => ({ name })));
  return { findMany, client: { material: { findMany } } as unknown as Pick<Prisma.TransactionClient, 'material'> };
}

describe('启用目录中的烫金颜色', () => {
  it('同一颜色的不同写法都算可用，自定义颜色按名称核对', () => {
    const item = { frontFoilColors: ['哑金', '蓝金'], backFoilColors: ['品牌金'], foilColors: ['哑金', '蓝金', '品牌金'] };
    expect(unavailableFoilColors(item, ['亚金', '蓝色', '品牌金'])).toEqual([]);
    expect(unavailableFoilColors(item, ['亚金'])).toEqual(['蓝金', '品牌金']);
  });

  it('只填整款颜色的历史草稿也会核对', () => {
    expect(unavailableFoilColors({ frontFoilColors: [], backFoilColors: [], foilColors: ['蓝色'] }, ['亚金'])).toEqual(['蓝色']);
  });

  it('逐款说明需要重选的颜色，没有图号时按顺序编号', async () => {
    const { client } = catalog('亚金');
    await expect(findUnavailableFoilColorSummary(client, [
      { frontFoilColors: ['亚金'] },
      { frontFoilColors: ['蓝色', '绿色'], fig: null },
      { frontFoilColors: ['红色'], fig: 8 },
    ])).resolves.toBe('第 2 款：烫金颜色「蓝金」「绿金」已停用或不可选，请重新选择；第 8 款：烫金颜色「红金」已停用或不可选，请重新选择');
  });

  it('没有烫金的款式不查询目录', async () => {
    const { client, findMany } = catalog();
    await expect(findUnavailableFoilColorSummary(client, [
      { frontFoilColors: [], backFoilColors: [], foilColors: [] },
      { foilColors: ['无颜色（纯彩印）'] },
    ])).resolves.toBeNull();
    expect(findMany).not.toHaveBeenCalled();
  });
});

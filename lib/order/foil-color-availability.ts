import type { Prisma } from '@/generated/prisma/client';
import { MaterialCategory } from '@/generated/prisma/enums';
import { foilColorIdentity, uniqueFoilColors } from './foil-color-identity';
import { foilColorLabel, NO_FOIL_COLOR } from './foil-colors';

type FoilColorSelection = {
  frontFoilColors?: readonly string[];
  backFoilColors?: readonly string[];
  foilColors?: readonly string[];
};

/** 款式已选、但启用目录中没有同一颜色身份的烫金颜色，按正面、反面顺序返回。 */
export function unavailableFoilColors(
  item: FoilColorSelection,
  activeNames: readonly string[],
): string[] {
  const active = new Set(activeNames.map(foilColorIdentity));
  return uniqueFoilColors([
    ...(item.frontFoilColors ?? []),
    ...(item.backFoilColors ?? []),
    ...(item.foilColors ?? []),
  ]).filter((color) => color !== NO_FOIL_COLOR && !active.has(foilColorIdentity(color)));
}

export function unavailableFoilColorMessage(
  item: FoilColorSelection,
  activeNames: readonly string[],
): string | null {
  const colors = unavailableFoilColors(item, activeNames);
  if (colors.length === 0) return null;
  return `烫金颜色${colors.map((color) => `「${foilColorLabel(color)}」`).join('')}已停用或不可选，请重新选择`;
}

/**
 * 新业务入口（工作台报价、建单报价、建单、提交）核对烫金颜色仍在启用目录，
 * 按款式顺序返回需要重选的说明。修改申请与取消结算沿用原工单的颜色，不调用这里。
 */
export async function findUnavailableFoilColors(
  client: Pick<Prisma.TransactionClient, 'material'>,
  items: readonly (FoilColorSelection & { fig?: number | null })[],
): Promise<{ fig: number; message: string }[]> {
  if (items.every((item) => unavailableFoilColors(item, []).length === 0)) return [];
  const active = await client.material.findMany({
    where: { category: MaterialCategory.FOIL, isActive: true },
    select: { name: true },
  });
  const names = active.map((material) => material.name);
  return items.flatMap((item, index) => {
    const message = unavailableFoilColorMessage(item, names);
    return message ? [{ fig: item.fig ?? index + 1, message }] : [];
  });
}

/** 工单级入口使用的说明；全部颜色可用时返回 null。 */
export async function findUnavailableFoilColorSummary(
  client: Pick<Prisma.TransactionClient, 'material'>,
  items: readonly (FoilColorSelection & { fig?: number | null })[],
): Promise<string | null> {
  const issues = await findUnavailableFoilColors(client, items);
  return issues.map((issue) => `第 ${issue.fig} 款：${issue.message}`).join('；') || null;
}

import { OrderItemPricingRoute, type OrderFoilTechnique } from '../../generated/prisma/enums';
import { OrderChangeRequestError } from './change-request-error';
import { hasSameFoilColors } from './foil-colors';
import { orderItemFoilPassCount, requiredPricingCraftGroups, resolveOrderItemFoilSides } from './pricing-route';

/** 专版平烫按颜色数量区分的工艺。 */
const FLAT_FOIL_COUNT_CRAFT_CODES = ['FLAT_FOIL_SINGLE', 'FLAT_FOIL_DOUBLE', 'FLAT_FOIL_TRIPLE'] as const;

type FoilSides = { frontFoilColors: string[]; backFoilColors: string[] };
type CraftSource = Partial<FoilSides> & {
  name: string;
  pricingRoute: OrderItemPricingRoute;
  foilTechnique: OrderFoilTechnique;
  foilColors: string[];
  isDoubleSided: boolean;
  crafts: string[];
};
type CraftReadClient = {
  craft: { findMany(args: {
    where: { OR: [{ id: { in: string[] } }, { code: { in: string[] } }] };
    select: { id: true; code: true; isActive: true };
  }): Promise<{ id: string; code: string; isActive: boolean }[]> };
};
type FoilChange = FoilSides & { foilFactsProvided: boolean };

/**
 * 专版平烫的工艺由颜色数量决定，改变颜色数量时改用对应的单色、双色或三色工艺，其余工艺不变。
 * 返回与 changes 顺序一致的工艺；没有变化的款式沿用原工艺。
 */
export async function resolveChangedItemCrafts(
  client: CraftReadClient,
  changes: readonly { change: FoilChange; source: CraftSource }[],
): Promise<string[][]> {
  const required = changes.map(({ change, source }) => requiredCraft(change, source));
  const codes = required.flatMap((group) => group ? [group.code] : []);
  if (codes.length === 0) return changes.map(({ source }) => source.crafts);

  const crafts = await client.craft.findMany({
    where: { OR: [{ id: { in: [...new Set(changes.flatMap(({ source }) => source.crafts))] } }, { code: { in: [...FLAT_FOIL_COUNT_CRAFT_CODES] } }] },
    select: { id: true, code: true, isActive: true },
  });
  const countCraftIds = new Set(crafts.filter((craft) => isCountCraft(craft.code)).map((craft) => craft.id));
  return changes.map(({ source }, index) => {
    const group = required[index];
    if (!group) return source.crafts;
    const target = crafts.find((craft) => craft.code === group.code && craft.isActive);
    if (!target) {
      throw new OrderChangeRequestError(`款式“${source.name}”修改颜色后需要“${group.label}”工艺，该工艺不存在或已停用，请先在工艺管理中启用`);
    }
    return [...new Set(source.crafts.map((id) => countCraftIds.has(id) ? target.id : id))];
  });
}

/** 颜色数量变化后需要的专版平烫工艺；工艺不随颜色数量变化时返回 null。 */
function requiredCraft(change: FoilChange, source: CraftSource): { code: string; label: string } | null {
  if (!change.foilFactsProvided) return null;
  const saved = resolveOrderItemFoilSides(source);
  if (hasSameFoilColors(change.frontFoilColors, saved.frontFoilColors) && hasSameFoilColors(change.backFoilColors, saved.backFoilColors)) return null;
  const before = orderItemFoilPassCount(source);
  const after = orderItemFoilPassCount({ frontFoilColors: change.frontFoilColors, backFoilColors: change.backFoilColors });
  if (source.pricingRoute !== OrderItemPricingRoute.CUSTOM_SINGLE_FLAT_FOIL || before === after || after === 0) return null;
  const [group] = requiredPricingCraftGroups({
    route: source.pricingRoute,
    foilColors: [],
    frontFoilColors: change.frontFoilColors,
    backFoilColors: change.backFoilColors,
    foilTechnique: source.foilTechnique,
  });
  const code = group?.anyOfCodes[0];
  return group && code && isCountCraft(code) ? { code, label: group.label } : null;
}

function isCountCraft(code: string): boolean {
  return (FLAT_FOIL_COUNT_CRAFT_CODES as readonly string[]).includes(code);
}

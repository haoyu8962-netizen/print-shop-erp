export const NO_FOIL_COLOR = '无颜色（纯彩印）';
export const MAX_ORDER_ITEM_FOIL_COLORS = 5;

/** Labels only: retain stored catalog names for pricing, ordering and history. */
const FOIL_COLOR_LABELS: Readonly<Record<string, string>> = {
  浅色: '浅金', 红色: '红金', 黑色: '黑金', 银色: '银金',
  蓝色: '蓝金', 透明色: '透明金', 绿色: '绿金',
};

export function foilColorLabel(color: string): string {
  return Object.hasOwn(FOIL_COLOR_LABELS, color) ? FOIL_COLOR_LABELS[color]! : color;
}

/** Inverse of foilColorLabel: a display name maps back to its stored catalog name. */
export function foilColorFromLabel(label: string): string {
  return Object.keys(FOIL_COLOR_LABELS).find((key) => FOIL_COLOR_LABELS[key] === label) ?? label;
}

/** Search both display names and legacy stored names without changing data. */
export function foilColorSearchValues(colors: readonly string[]): string[] {
  return [...new Set(colors.flatMap((color) => {
    const label = foilColorLabel(color);
    const aliases = Object.keys(FOIL_COLOR_LABELS).filter((key) => FOIL_COLOR_LABELS[key] === label);
    return [color, label, ...aliases];
  }))];
}

export function formatFoilColors(
  colors: readonly string[] | null | undefined,
  empty = '—',
): string {
  return colors && colors.length > 0 ? colors.map(foilColorLabel).join('、') : empty;
}

/**
 * 选择颜色时的按钮名称。显示名与另一个已选颜色的存储名相同时（红色与红金并存）
 * 保留存储名，避免两个按钮同名。色名可以包含逗号，不能按标点分隔。
 */
export function foilColorChoiceLabel(color: string, selected: readonly string[] = []): string {
  const label = foilColorLabel(color);
  return label !== color && selected.includes(label) ? color : label;
}

/** 同一组颜色不因顺序或重复值不同而视为修改。 */
export function hasSameFoilColors(left: readonly string[], right: readonly string[]): boolean {
  const leftSet = new Set(left);
  const rightSet = new Set(right);
  return leftSet.size === rightSet.size && [...leftSet].every((color) => rightSet.has(color));
}

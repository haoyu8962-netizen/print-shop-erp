// 现行纸张叫法与建单展示顺序（业主 2026-09-23，DECISIONS 同日）。
// 只影响显示：库里的纸张名称、计价键和历史价格都保持原样，所以每个
// 展示纸张的地方都要经过 paperDisplayLabel，不能直接改存储值。

export const PAPER_TERMS: ReadonlyArray<readonly [RegExp, string]> = [
  [/珠光(?:闪红|暗红)/gu, '暗红珠光纸'],
  [/珠光艳闪/gu, '艳红珠光纸'],
  [/金葱(?!纸)/gu, '金葱纸'],
  // 「红卡盒子」是包装盒型，不是纸张。
  [/红卡(?![纸盒])/gu, '红卡纸'],
  [/冰白纸/gu, '冰白珠光纸'],
  // 业主保留「160g杂色珠光」（带专版 +0.03），重复的「160g杂色珠光纸」已停用。
  [/杂色珠光(?!纸)/gu, '杂色珠光纸'],
];

/** Current paper terminology; persisted catalog facts and historical prices keep their identity. */
export function paperDisplayLabel(label: string): string {
  return PAPER_TERMS.reduce((text, [pattern, term]) => text.replace(pattern, term), label);
}

/** 纸张名称是否已写明这一克重；g、gsm、克都算，后面可以直接跟英文名称；160g 不等于 60g、1600g 或 160.5g。 */
export function paperNameIncludesWeight(name: string, weight: number): boolean {
  return new RegExp(`(?:^|[^\\d.])${weight}(?:\\.0+)?\\s*(?:g|克)`, 'i').test(name);
}

/** 款式纸张的展示名：现行叫法加克重；名称里已写同一克重时不再追加。 */
export function orderItemPaperLabel(rawType: string | null, weight: number | null): string | null {
  if (!rawType) return null;
  const type = paperDisplayLabel(rawType);
  return weight && !paperNameIncludesWeight(type, weight) ? `${type} ${weight}g` : type;
}

// Search runs against stored names, but users type what the screen shows.
const STORED_PAPER_TERMS: ReadonlyArray<readonly [string, readonly string[]]> = [
  ['暗红珠光纸', ['珠光闪红', '珠光暗红']],
  ['艳红珠光纸', ['珠光艳闪']],
  ['金葱纸', ['金葱']],
  ['红卡纸', ['红卡']],
  ['冰白珠光纸', ['冰白纸']],
  ['杂色珠光纸', ['杂色珠光']],
];

/**
 * Stored spellings that display as text containing `value` around one term: the
 * whole term, a fragment inside it, or text that runs into its start or out of its end.
 */
function storedTermVariants(value: string, display: string, stored: readonly string[]): string[] {
  if (!value) return [];
  if (value.includes(display)) return stored.map((name) => value.replaceAll(display, name));
  if (display.includes(value)) return [...stored];
  const variants: string[] = [];
  for (let size = Math.min(value.length, display.length) - 1; size > 0; size -= 1) {
    if (value.endsWith(display.slice(0, size))) {
      const before = value.slice(0, value.length - size);
      variants.push(...stored.map((name) => before + name));
    }
    if (value.startsWith(display.slice(display.length - size))) {
      const after = value.slice(size);
      variants.push(...stored.map((name) => name + after));
    }
  }
  return variants;
}

/**
 * The typed text plus the stored spellings it may refer to, for contains-matching.
 * Users may type any part of a displayed name, so a fragment such as 艳红 also
 * reaches 珠光艳闪. Values already covered by a shorter value are dropped.
 */
export function paperSearchValues(query: string): string[] {
  let values = [query];
  for (const [display, stored] of STORED_PAPER_TERMS) {
    values = [...values, ...values.flatMap((value) => storedTermVariants(value, display, stored))];
  }
  const unique = [...new Set(values)];
  return unique.filter(
    (value) => value === query || !unique.some((other) => other !== value && value.includes(other)),
  );
}

/**
 * 精确筛选纸张时可接受的全部写法：只含现行展示名与输入相同的名称，
 * 这样筛选结果与按展示名分组的统计一致。
 */
export function paperFilterValues(query: string): string[] {
  const display = paperDisplayLabel(query);
  let values = [display];
  for (const [term, stored] of STORED_PAPER_TERMS) {
    values = values.flatMap(value => value.includes(term) ? [value, ...stored.map(name => value.replaceAll(term, name))] : [value]);
  }
  return [...new Set([query, ...values])].filter(value => paperDisplayLabel(value) === display);
}

/**
 * 建单纸张按钮的顺序（按显示名）。尚未建档的纸张先占位，建好物料和价格后
 * 自动排到这里；清单外的纸张排在最后并保持原有相对顺序。
 */
export const PAPER_DISPLAY_ORDER: readonly string[] = [
  '艳红珠光纸',
  '暗红珠光纸',
  '触感纸',
  '金葱纸',
  '红卡纸',
  '米金珠光纸',
  '紫色珠光纸',
  '黄色珠光纸',
  '粉色珠光纸',
  '金色珠光纸',
  '玫红珠光纸',
  '杂色珠光纸',
  '暗紫珠光纸',
  '紫色红珠光纸',
  '冰白珠光纸',
  '铜版纸',
];

/** Position of a displayed paper label; unlisted papers share the last rank. */
export function paperDisplayRank(label: string): number {
  const index = PAPER_DISPLAY_ORDER.indexOf(label);
  return index < 0 ? PAPER_DISPLAY_ORDER.length : index;
}

import type { CreateOrderInput } from '@/lib/auth/schemas';
import type { ExternalCreateOrderOptions } from '@/lib/order/create-order-options';
import { designItemIndexes } from '@/lib/order/design-groups';
import {
  externalOrderPaperFromType,
  externalOrderPapersForRoute,
  externalOrderWeightOptionsForSelection,
  type ExternalOrderCatalogProduct,
  type ExternalOrderPaper,
} from '@/lib/order/order-item-catalog';
import { normalizeExternalOrderItem } from '@/lib/order/order-item-configuration';
import {
  orderItemSelectionUpdate,
  type OrderItemSelectionChange,
} from '@/lib/order/order-item-selection';
import type { PricingCraftIdentity } from '@/lib/order/pricing-route';
import { paperDisplayRank } from '@/lib/rules/paper-label';

type Item = CreateOrderInput['items'][number];
type SharedMaterial = { paperKey: string; weight: number };
type RouteChange = Extract<OrderItemSelectionChange, { type: 'route' }>;
type PaperChange = Extract<OrderItemSelectionChange, { type: 'paper' }>;
type WeightChange = Extract<OrderItemSelectionChange, { type: 'weight' }>;

type DesignSelectionCatalog = {
  crafts: readonly PricingCraftIdentity[];
  products: readonly ExternalOrderCatalogProduct[];
  options?: ExternalCreateOrderOptions;
};
/** 未执行的选择：`field` 是提示的显示位置，`message` 是原因，`recovery` 是恢复动作。 */
export type DesignSelectionIssue = {
  field: 'route' | 'material';
  message: string;
  recovery: string;
};
type DesignSelectionResult =
  | { status: 'unchanged' }
  | { status: 'rejected'; issue: DesignSelectionIssue }
  | { status: 'updated'; items: { index: number; item: Item }[] };

const SPECIFICATION_RECOVERY = '请先移除或调整这些规格，或添加设计款分开填写。';

function enabledWeights(
  paper: ExternalOrderPaper,
  route: Item['pricingRoute'],
  specification: string | null,
): number[] {
  return externalOrderWeightOptionsForSelection(paper, route, specification ?? '')
    .filter((option) => !option.disabled)
    .map((option) => option.value);
}

/** 各规格都在售的纸张与克重，按纸张展示顺序取第一种。 */
function findSharedMaterial(
  papers: readonly ExternalOrderPaper[],
  route: Item['pricingRoute'],
  items: readonly Item[],
): SharedMaterial | null {
  for (const paper of papers) {
    const [first = [], ...others] = items.map((item) =>
      enabledWeights(paper, route, item.specification),
    );
    const weight = first.find((value) => others.every((weights) => weights.includes(value)));
    if (weight !== undefined) return { paperKey: paper.key, weight };
  }
  return null;
}

/** 手填的克重在目录中但已缺货：保留填写的值，由页面提示重新选择，不替换成其他克重。 */
function choosesOutOfStockWeight(item: Item, catalog: DesignSelectionCatalog): boolean {
  const paper = externalOrderPaperFromType(catalog.products, item.paperType, catalog.options?.papers);
  return paper !== null && externalOrderWeightOptionsForSelection(paper, item.pricingRoute, item.specification ?? '')
    .some((option) => option.value === item.paperWeightGsm && option.disabled);
}

/**
 * 单个款式执行一次选择，建单页与销售工作台（含打样）共用；返回 null 表示没有变化。
 * `generateName` 为 true 时按新的选择重新生成款名，默认保留建单人填写的名称。
 */
export function selectOrderItem(
  item: Item,
  change: OrderItemSelectionChange,
  catalog: DesignSelectionCatalog,
  { material, generateName = false }: { material?: SharedMaterial; generateName?: boolean } = {},
): Item | null {
  const selected = orderItemSelectionUpdate(item, change, catalog.products, catalog.options);
  if (!selected) return null;
  if (change.type === 'customSize' || change.type === 'dimension') return selected.item;
  return normalizeExternalOrderItem({
    ...selected.options,
    ...(material ? { paperKey: material.paperKey, resetPaper: false, resetSpecification: false } : {}),
    item: material ? { ...selected.item, paperWeightGsm: material.weight } : selected.item,
    crafts: catalog.crafts,
    products: catalog.products,
    paperMaterials: catalog.options?.papers,
    preserveCustomSize: selected.options.preserveCustomSize ?? true,
    preserveName: !generateName,
    keepUnavailable: change.type === 'foil' || change.type === 'technique' || change.type === 'printFoil' ||
      (change.type === 'weight' && choosesOutOfStockWeight(selected.item, catalog)),
  });
}

function keepsSize(before: Item, after: Item): boolean {
  return after.specification === before.specification &&
    (after.customSizeRequested === true) === (before.customSizeRequested === true);
}

function sharesMaterial(left: Item, right: Item): boolean {
  return left.paperType === right.paperType && left.paperWeightGsm === right.paperWeightGsm;
}

function specificationNames(items: readonly Item[]): string {
  return [...new Set(items.map((item) =>
    `「${item.specification ?? '待选规格'}${item.customSizeRequested ? '（改尺寸）' : ''}」`))].join('');
}

function specificationIssue(type: 'route' | 'paper' | 'weight', blocked: readonly Item[]): DesignSelectionIssue {
  const names = specificationNames(blocked);
  if (type === 'route')
    return { field: 'route', message: `${names}不能改为所选工单类型`, recovery: SPECIFICATION_RECOVERY };
  return {
    field: 'material',
    message: `${names}没有所选${type === 'paper' ? '纸张' : '克重'}`,
    recovery: SPECIFICATION_RECOVERY,
  };
}

/** 更换工单类型时按展示顺序选择各规格共用的纸张；指定纸张时只确定共用的克重。 */
function resolveSharedMaterial(
  members: readonly Item[],
  change: RouteChange | PaperChange,
  catalog: DesignSelectionCatalog,
): { material: SharedMaterial } | { issue: DesignSelectionIssue } {
  const route = change.type === 'route' ? change.value : members[0].pricingRoute;
  const papers = externalOrderPapersForRoute(catalog.products, route, catalog.options?.papers)
    .filter((paper) => change.type === 'route' || paper.key === change.value)
    .sort((left, right) => paperDisplayRank(left.label) - paperDisplayRank(right.label));
  const material = findSharedMaterial(papers, route, members);
  if (material) return { material };
  const blocked = members.filter((item) =>
    papers.every((paper) => !enabledWeights(paper, route, item.specification).length));
  if (blocked.length) return { issue: specificationIssue(change.type, blocked) };
  return { issue: change.type === 'route'
    ? { field: 'route', message: '所选工单类型没有各规格共用的纸张和克重', recovery: SPECIFICATION_RECOVERY }
    : { field: 'material', message: '所选纸张没有各规格共用的克重', recovery: SPECIFICATION_RECOVERY } };
}

/** 工单类型、纸张和克重由设计款的全部规格共用：任一规格不能保留原规格与尺寸时，整组不变。 */
function updateSharedSelection(
  items: readonly Item[],
  indexes: readonly number[],
  change: RouteChange | PaperChange | WeightChange,
  catalog: DesignSelectionCatalog,
): DesignSelectionResult {
  const shared = change.type === 'weight' ? null
    : resolveSharedMaterial(indexes.map((index) => items[index]), change, catalog);
  if (shared && 'issue' in shared) return { status: 'rejected', issue: shared.issue };
  const updated = indexes.flatMap((index) => {
    const item = selectOrderItem(items[index], change, catalog, { material: shared?.material });
    return item ? [{ index, item }] : [];
  });
  if (!updated.length) return { status: 'unchanged' };
  const requested = change.type === 'weight'
    ? updated.find(({ item }) => item.paperWeightGsm === change.value) ?? updated[0]
    : updated[0];
  const blocked = updated
    .filter(({ index, item }) => !keepsSize(items[index], item) || !sharesMaterial(item, requested.item))
    .map(({ index }) => items[index]);
  return blocked.length
    ? { status: 'rejected', issue: specificationIssue(change.type, blocked) }
    : { status: 'updated', items: updated };
}

/** 一次选择对设计款的完整结果；调用方按返回值整组写入，或显示原因并保持原值。 */
export function updateDesignSelection({ items, index, change, catalog }: {
  items: readonly Item[];
  index: number;
  change: OrderItemSelectionChange;
  catalog: DesignSelectionCatalog;
}): DesignSelectionResult {
  const design = designItemIndexes(items, index);
  if (!orderItemSelectionUpdate(items[index], change, catalog.products, catalog.options)) return { status: 'unchanged' };
  if (design.length > 1 && (change.type === 'route' || change.type === 'paper' || change.type === 'weight'))
    return updateSharedSelection(items, design, change, catalog);
  const lineOnly = change.type === 'specification' || change.type === 'customSize' || change.type === 'dimension';
  const updated = (lineOnly ? [index] : design).flatMap((member) => {
    const item = selectOrderItem(items[member], change, catalog);
    return item ? [{ index: member, item }] : [];
  });
  if (!updated.length) return { status: 'unchanged' };
  const sibling = design.find((member) => member !== index);
  // 规格只属于当前行，但重新匹配可能更换纸张或克重，而设计款只能使用一种材料。
  if (change.type === 'specification' && sibling !== undefined &&
      (updated[0].item.specification !== change.value || !sharesMaterial(updated[0].item, items[sibling])))
    return { status: 'rejected', issue: {
      field: 'material',
      message: `「${change.value}」没有当前的纸张或克重，不能与设计款的其他规格共用材料`,
      recovery: '请先调整纸张或克重，或添加设计款分开填写。',
    } };
  return { status: 'updated', items: updated };
}

/** 设计款当前的规格与材料；任一项变化后，之前未执行的选择提示不再适用。 */
export function designSelectionFacts(items: readonly Item[], index: number): string {
  return JSON.stringify(designItemIndexes(items, index).map((member) => {
    const item = items[member];
    return item ? [member, item.designGroupKey ?? null, item.pricingRoute, item.specification,
      item.customSizeRequested === true, item.paperType, item.paperWeightGsm] : null;
  }));
}

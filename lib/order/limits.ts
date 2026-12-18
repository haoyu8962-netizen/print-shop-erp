/** 每张工单的规格明细上限，录入、整单报价、提交和修改工单共用。 */
export const MAX_ORDER_ITEMS_PER_ORDER = 50;
export const ORDER_ITEM_LIMIT_MESSAGE = `单工单款式不超过 ${MAX_ORDER_ITEMS_PER_ORDER} 项`;
/** 每张工单的包装组上限：混装的规格合为一组，其余规格各为一组。 */
export const MAX_ORDER_PACKAGING_GROUPS = 20;
export const ORDER_PACKAGING_GROUP_LIMIT_MESSAGE = `单工单包装组不超过 ${MAX_ORDER_PACKAGING_GROUPS} 组`;
/** 物料名称最多字数，纸张资料同样适用。 */
export const MAX_MATERIAL_NAME_LENGTH = 64;
/** 工单上的纸张名称最多字数：物料名称前最多再加 2000g 这样的克重。 */
export const MAX_PAPER_LABEL_LENGTH = MAX_MATERIAL_NAME_LENGTH + '2000g'.length;

/** 包装组超过上限时给录入人员的说明；未超过时为 null。 */
export function packagingGroupLimitIssue(groupCount: number): string | null {
  return groupCount > MAX_ORDER_PACKAGING_GROUPS
    ? `每张工单最多 ${MAX_ORDER_PACKAGING_GROUPS} 个包装组（混装的规格合为 1 组），当前 ${groupCount} 组。请移除部分规格，其余另建工单。`
    : null;
}

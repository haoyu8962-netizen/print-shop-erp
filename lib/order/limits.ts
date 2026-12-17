export const MAX_ORDER_ITEMS_PER_ORDER = 50;
/** 物料名称最多字数，纸张资料同样适用。 */
export const MAX_MATERIAL_NAME_LENGTH = 64;
/** 工单上的纸张名称最多字数：物料名称前最多再加 2000g 这样的克重。 */
export const MAX_PAPER_LABEL_LENGTH = MAX_MATERIAL_NAME_LENGTH + '2000g'.length;

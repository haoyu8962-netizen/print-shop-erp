import { OrderItemPricingRoute } from '@/generated/prisma/enums';
import type { CreateOrderInput } from '@/lib/auth/schemas';
import { catalogPaperFamilyLabel, parseCatalogPaperWeight } from '@/lib/order/catalog-pricing-facts';
import { unavailableFoilColorMessage, unavailableFoilColors } from '@/lib/order/foil-color-availability';
import {
  externalOrderAvailableSpecifications,
  externalOrderPaperFromType,
  externalOrderPapersForRoute,
  externalOrderWeightOptionsForSelection,
  type ExternalOrderCatalogProduct,
  type ExternalOrderPaper,
  type ExternalOrderPaperMaterial,
} from '@/lib/order/order-item-catalog';
import { paperDisplayLabel } from '@/lib/rules/paper-label';

type UnavailableOrderItemSelection = {
  /** 需要重新选择的选项，提示显示在它下方。 */
  field: 'paper' | 'weight' | 'specification' | 'foil-front' | 'foil-back';
  message: string;
};

/** 专版手填的目录外克重；目录已有的克重（包括缺货）一律按目录处理。 */
export function isManualPaperWeight(
  item: Pick<CreateOrderInput['items'][number], 'pricingRoute' | 'paperWeightGsm' | 'manualPaperWeight'>,
  paper: ExternalOrderPaper,
): boolean {
  return item.manualPaperWeight === true && item.paperWeightGsm !== null &&
    item.pricingRoute === OrderItemPricingRoute.CUSTOM_SINGLE_FLAT_FOIL &&
    !paper.variants.some((variant) => variant.route === item.pricingRoute && variant.weight === item.paperWeightGsm);
}

/** 款式中已经选定、但当前目录不再供应的材料与规格；尚未选择的项目不列入。 */
export function unavailableOrderItemSelections(
  item: Pick<CreateOrderInput['items'][number],
    'pricingRoute' | 'paperType' | 'paperWeightGsm' | 'manualPaperWeight' | 'specification'
    | 'frontFoilColors' | 'backFoilColors' | 'foilColors'>,
  products: readonly ExternalOrderCatalogProduct[],
  paperMaterials?: readonly ExternalOrderPaperMaterial[],
  /** 启用的烫金颜色；不传时只检查纸张、克重与规格。 */
  foilColorNames?: readonly string[],
):UnavailableOrderItemSelection[] {
  const { pricingRoute: route, paperType, specification } = item;
  const papers = externalOrderPapersForRoute(products, route, paperMaterials);
  const enabledWeights = (paper: (typeof papers)[number]) =>
    externalOrderWeightOptionsForSelection(paper, route, specification ?? '')
      .filter((option) => !option.disabled)
      .map((option) => option.value);
  const issues: UnavailableOrderItemSelection[] = [];
  const specificationSold = !specification || papers.some((paper) => enabledWeights(paper).length > 0);
  if (paperType) {
    const label = paperDisplayLabel(catalogPaperFamilyLabel(paperType));
    const weight = item.paperWeightGsm ?? parseCatalogPaperWeight(paperType);
    const key = externalOrderPaperFromType(products, paperType, paperMaterials)?.key;
    const paper = papers.find((candidate) => candidate.key === key);
    if (!paper || externalOrderAvailableSpecifications(paper, route).length === 0) {
      issues.push({
        field: 'paper',
        message: `${label}${weight === null ? '' : ` ${weight}g`} 已停用或缺货，请重新选择纸张`,
      });
    } else if (specification && specificationSold) {
      const weights = enabledWeights(paper);
      if (weights.length === 0)
        issues.push({ field: 'paper', message: `${label}不再供应「${specification}」，请重新选择纸张或规格` });
      else if (weight !== null && !weights.includes(weight) && !isManualPaperWeight(item, paper))
        issues.push({ field: 'weight', message: `${label} ${weight}g 已停用或缺货，请重新选择克重` });
    }
  }
  if (!specificationSold)
    issues.push({ field: 'specification', message: `规格「${specification}」已停用或缺货，请重新选择规格` });
  const foilMessage = foilColorNames && unavailableFoilColorMessage(item, foilColorNames);
  if (foilMessage) {
    const back = unavailableFoilColors({ frontFoilColors: item.frontFoilColors }, foilColorNames).length === 0 &&
      unavailableFoilColors({ backFoilColors: item.backFoilColors }, foilColorNames).length > 0;
    issues.push({ field: back ? 'foil-back' : 'foil-front', message: foilMessage });
  }
  return issues;
}

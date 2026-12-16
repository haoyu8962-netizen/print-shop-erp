import type { CreateOrderInput } from '@/lib/auth/schemas';
import { isCoatedOrderPaper } from './order-item-material';
import {
  OrderItemPricingRoute,
  OrderProductStructure,
  OrderFoilTechnique,
  OrderLamination,
} from '@/generated/prisma/enums';
import {
  ORDER_PRICING_ROUTE_LABELS,
  normalizeCraftIdsForPricingRoute,
  requiredPricingCraftGroups,
  type PricingCraftIdentity,
} from '@/lib/order/pricing-route';
import {
  externalOrderPapersForRoute,
  externalOrderSpecificationsForRoute,
  externalOrderDefaultSpecification,
  externalOrderWeightOptionsForSelection,
  externalOrderAvailableSpecifications,
  externalOrderPaperFromType,
  externalOrderPaperType,
  externalOrderDimensions,
  externalOrderCatalogCandidates,
  externalOrderProductStructure,
  externalOrderStyleName,
  type ExternalOrderPaperMaterial,
  type ExternalOrderPaperKey,
  type ExternalOrderCatalogProduct,
} from '@/lib/order/order-item-catalog';
import { catalogPaperFamilyLabel } from '@/lib/order/catalog-pricing-facts';
import { isManualPaperWeight, unavailableOrderItemSelections } from '@/lib/order/order-item-availability';
import { paperDisplayLabel, paperDisplayRank } from '@/lib/rules/paper-label';

export function createBlankItem(
  crafts: readonly PricingCraftIdentity[],
): CreateOrderInput['items'][number] {
  return {
    fig: 1,
    name: '',
    productId: null,
    pricingRoute: OrderItemPricingRoute.STOCK_BLANK,
    productStructure: OrderProductStructure.UNSPECIFIED,
    artworkVersion: null,
    plateGroupId: null,
    pricingGroup: null,
    manualQuoteReason: null,
    specification: null,
    actualWidthMm: null,
    actualHeightMm: null,
    paperType: null,
    paperWeightGsm: null,
    quantity: 1000,
    pack: 10,
    crafts: normalizeCraftIdsForPricingRoute(
      OrderItemPricingRoute.STOCK_BLANK,
      [],
      crafts,
    ),
    frontFoilColors: ['哑金'],
    backFoilColors: [],
    foilColors: ['哑金'],
    foilTechnique: OrderFoilTechnique.FLAT,
    hasLocalFoil: true,
    printColors: [],
    lamination: OrderLamination.NONE,
    isDoubleSided: false,
    isDoubleColor: false,
    unitPrice: null,
    fixedFee: null,
    suggestedSubtotal: null,
    priceOverrideReason: null,
    remark: null,
  };
}

function resolveExternalOrderCraftIds(
  item: CreateOrderInput['items'][number],
  crafts: readonly PricingCraftIdentity[],
): string[] {
  const groups = requiredPricingCraftGroups({
    route: item.pricingRoute,
    foilColors: item.foilColors,
    frontFoilColors: item.frontFoilColors,
    backFoilColors: item.backFoilColors,
    isDoubleSided: item.isDoubleSided,
    foilTechnique: item.foilTechnique,
  });
  const resolved = groups.flatMap((group) => {
    const craft = crafts.find(
      (candidate) =>
        candidate.code && group.anyOfCodes.includes(candidate.code),
    );
    return craft ? [craft.id] : [];
  });
  return normalizeCraftIdsForPricingRoute(item.pricingRoute, resolved, crafts);
}

/** 按工单类型整理烫金、覆膜和彩印参数；`paperLabel` 决定彩印是否需要覆膜。 */
function normalizeCraftFacts(
  item: CreateOrderInput['items'][number],
  paperLabel: string | null,
) {
  const route = item.pricingRoute;
  // Catalog names are the selectable identities, not display aliases.
  let frontFoilColors = [...new Set(item.frontFoilColors)];
  let backFoilColors = [...new Set(item.backFoilColors)];
  let foilTechnique = item.foilTechnique;
  let hasLocalFoil = item.hasLocalFoil;
  let printColors = [...item.printColors];
  let lamination = item.lamination;
  if (route === OrderItemPricingRoute.STOCK_BLANK) {
    frontFoilColors = frontFoilColors.slice(0, 3);
    backFoilColors = backFoilColors.slice(0, 3);
    foilTechnique = OrderFoilTechnique.FLAT;
    hasLocalFoil = true;
    printColors = [];
    lamination = OrderLamination.NONE;
  } else if (route === OrderItemPricingRoute.CUSTOM_SINGLE_FLAT_FOIL) {
    frontFoilColors = frontFoilColors.slice(0, 3);
    backFoilColors = [];
    foilTechnique =
      foilTechnique === OrderFoilTechnique.RELIEF ||
      foilTechnique === OrderFoilTechnique.RAISED
        ? foilTechnique
        : OrderFoilTechnique.FLAT;
    hasLocalFoil = false;
    printColors = [];
    lamination = OrderLamination.NONE;
  } else if (route === OrderItemPricingRoute.COLOR_PRINT) {
    frontFoilColors = frontFoilColors.slice(0, 3);
    backFoilColors = backFoilColors.slice(0, 3);
    printColors = ['彩印'];
    if (frontFoilColors.length + backFoilColors.length === 0) {
      foilTechnique = OrderFoilTechnique.NONE;
      hasLocalFoil = false;
    } else if (
      foilTechnique === OrderFoilTechnique.NONE ||
      foilTechnique === OrderFoilTechnique.UNSPECIFIED
    ) {
      foilTechnique = OrderFoilTechnique.FLAT;
    }
    lamination =
      isCoatedOrderPaper(paperLabel)
        ? lamination === OrderLamination.NONE
          ? OrderLamination.MATTE
          : lamination
        : OrderLamination.NONE;
  }
  return {
    frontFoilColors,
    backFoilColors,
    foilColors: [...new Set([...frontFoilColors, ...backFoilColors])],
    foilTechnique,
    hasLocalFoil,
    lamination,
    printColors,
    isDoubleSided: backFoilColors.length > 0,
    isDoubleColor: frontFoilColors.length + backFoilColors.length > 1,
  };
}

export function normalizeExternalOrderItem(args: {
  item: CreateOrderInput['items'][number];
  crafts: readonly PricingCraftIdentity[];
  products: readonly ExternalOrderCatalogProduct[];
  paperMaterials?: readonly ExternalOrderPaperMaterial[];
  paperKey?: ExternalOrderPaperKey;
  resetPaper?: boolean;
  resetSpecification?: boolean;
  preserveCustomSize?: boolean;
  /**
   * Keep the caller's item name. The create form lets people name each design
   * (DECISIONS 2026-09-26); 打样 and the workbench still take the generated name.
   */
  preserveName?: boolean;
  /** 已选的材料或规格不再供应时保持原样，由页面提示重新选择；未改动材料的操作都应传入。 */
  keepUnavailable?: boolean;
}): CreateOrderInput['items'][number] {
  const route = args.item.pricingRoute;
  if (args.keepUnavailable &&
      unavailableOrderItemSelections(args.item, args.products, args.paperMaterials).length > 0) {
    const { paperType, paperWeightGsm, specification } = args.item;
    const kept = {
      ...args.item,
      ...normalizeCraftFacts(args.item, paperType),
      name: args.preserveName || !paperType || paperWeightGsm === null || !specification
        ? args.item.name
        : externalOrderStyleName({
            routeLabel: ORDER_PRICING_ROUTE_LABELS[route],
            paperLabel: paperDisplayLabel(catalogPaperFamilyLabel(paperType)),
            weight: paperWeightGsm,
            specification,
          }),
    };
    return { ...kept, crafts: resolveExternalOrderCraftIds(kept, args.crafts) };
  }
  // Fallback picks follow the owner's paper order (DECISIONS 2026-09-23), so adding
  // papers to the catalog cannot silently change the default. Stable sort.
  const routePapers = [...externalOrderPapersForRoute(
    args.products,
    route,
    args.paperMaterials,
  )].sort((left, right) => paperDisplayRank(left.label) - paperDisplayRank(right.label));
  const specifications = externalOrderSpecificationsForRoute(
    args.products,
    route,
  );
  const requestedSpecification = args.item.specification ?? '';
  const specificationSold = !args.resetSpecification && routePapers.some((candidate) =>
    externalOrderAvailableSpecifications(candidate, route).includes(requestedSpecification));
  let specification =
    !args.resetSpecification && specifications.includes(requestedSpecification)
      ? requestedSpecification
      : externalOrderDefaultSpecification(args.products, route) ||
        specifications[0] ||
        '';
  const availableRoutePapers = routePapers.filter((candidate) =>
    externalOrderWeightOptionsForSelection(
      candidate,
      route,
      specification,
    ).some((option) => !option.disabled),
  );
  const inferredPaper = externalOrderPaperFromType(
    args.products,
    args.item.paperType,
    args.paperMaterials,
  );
  // 原规格不再供应时，换纸可以改用新纸张供应的规格，避免纸张与规格互相禁用。
  const paperDecidesSpecification = route === OrderItemPricingRoute.STOCK_BLANK ||
    (args.paperKey !== undefined && !specificationSold);
  const selectablePapers = paperDecidesSpecification
    ? routePapers.filter((paper) => externalOrderAvailableSpecifications(paper, route).length > 0)
    : availableRoutePapers;
  const requestedPaper = args.paperKey
    ? selectablePapers.find((paper) => paper.key === args.paperKey)
    : undefined;
  if (args.paperKey && !requestedPaper && route === OrderItemPricingRoute.STOCK_BLANK) return args.item;
  const paper =
    requestedPaper ??
    (!args.resetPaper &&
    inferredPaper &&
    availableRoutePapers.some(
      (candidate) => candidate.key === inferredPaper.key,
    )
      ? inferredPaper
      : availableRoutePapers[0] ?? selectablePapers[0]);
  if (!paper) return args.item;
  if (paperDecidesSpecification) {
    // Paper selection must remain reachable when papers offer disjoint sizes.
    // Keep the current size when sold; otherwise choose a sold size on this paper.
    const soldSpecifications = externalOrderAvailableSpecifications(paper, route);
    if (!soldSpecifications.includes(specification)) specification = soldSpecifications[0] ?? '';
  }

  const weightOptions = externalOrderWeightOptionsForSelection(
    paper,
    route,
    specification,
  );
  const enabledWeights = weightOptions
    .filter((option) => !option.disabled)
    .map((option) => option.value);
  const currentWeight = args.item.paperWeightGsm ?? enabledWeights[0] ?? null;
  const configuredCurrentWeight = weightOptions.find(
    (option) => option.value === currentWeight,
  );
  const manualPaperWeight = paper.key === inferredPaper?.key && isManualPaperWeight(args.item, paper);
  const weight =
    currentWeight !== null &&
    (manualPaperWeight || (configuredCurrentWeight && !configuredCurrentWeight.disabled))
      ? currentWeight
      : (enabledWeights[0] ?? currentWeight);
  if (weight === null) return args.item;
  const paperType = manualPaperWeight
    ? `${weight}g${catalogPaperFamilyLabel(args.item.paperType ?? '')}`
    : externalOrderPaperType(paper, route, specification, weight);
  if (!paperType) return args.item;

  const dimensions = externalOrderDimensions(specification);
  const customSizeRequested = args.preserveCustomSize !== false && route === OrderItemPricingRoute.CUSTOM_SINGLE_FLAT_FOIL &&
    args.item.customSizeRequested === true;
  const candidates = externalOrderCatalogCandidates(
    args.products,
    route,
    paperType,
    specification,
  );
  const catalogProduct =
    candidates.find((product) => product.id === args.item.productId) ??
    (candidates.length === 1 ? candidates[0] : null);
  const routeLabel = ORDER_PRICING_ROUTE_LABELS[route];
  const next: CreateOrderInput['items'][number] = {
    ...args.item,
    name: args.preserveName
      ? args.item.name
      : externalOrderStyleName({
          routeLabel,
          paperLabel: paper.label,
          weight,
          specification,
        }),
    productId: route === OrderItemPricingRoute.STOCK_BLANK ? null : catalogProduct?.id ?? null,
    pricingRoute: route,
    productStructure: externalOrderProductStructure(specification),
    specification,
    customSizeRequested,
    actualWidthMm: customSizeRequested ? args.item.actualWidthMm : (dimensions?.widthMm ?? null),
    actualHeightMm: customSizeRequested ? args.item.actualHeightMm : (dimensions?.heightMm ?? null),
    paperType,
    paperWeightGsm: weight,
    manualPaperWeight: manualPaperWeight || undefined,
    ...normalizeCraftFacts(args.item, paper.label),
    manualQuoteReason: null,
    unitPrice: null,
    fixedFee: null,
    suggestedSubtotal: null,
    priceOverrideReason: null,
  };
  return { ...next, crafts: resolveExternalOrderCraftIds(next, args.crafts) };
}

/**
 * 打样沿用系统生成的款名：建单页的设计款名称改由建单人填写（DECISIONS 2026-09-26），
 * 打样与寄样品保持原规则，因此从建单页带过来的款式在打样时重新取生成名。
 */
export function withGeneratedStyleName(
  item: CreateOrderInput['items'][number],
  crafts: readonly PricingCraftIdentity[],
  products: readonly ExternalOrderCatalogProduct[],
  paperMaterials?: readonly ExternalOrderPaperMaterial[],
): CreateOrderInput['items'][number] {
  const generated = normalizeExternalOrderItem({
    item, crafts, products, paperMaterials, preserveCustomSize: true, keepUnavailable: true,
  }).name;
  return generated && generated !== item.name ? { ...item, name: generated } : item;
}

export function createExternalOrderItem(
  crafts: readonly PricingCraftIdentity[],
  products: readonly ExternalOrderCatalogProduct[],
  paperMaterials: readonly ExternalOrderPaperMaterial[],
  defaultFoilColor?: string | null,
): CreateOrderInput['items'][number] {
  const blank = {
    ...createBlankItem(crafts),
    frontFoilColors: defaultFoilColor ? [defaultFoilColor] : [],
    foilColors: defaultFoilColor ? [defaultFoilColor] : [],
  };
  return normalizeExternalOrderItem({
    item: blank,
    crafts,
    products,
    paperMaterials,
    resetPaper: true,
    resetSpecification: true,
  });
}

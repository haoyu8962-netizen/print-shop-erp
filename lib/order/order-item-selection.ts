import {
  OrderItemPricingRoute,
  OrderFoilTechnique,
  OrderLamination,
} from '@/generated/prisma/enums';
import type { CreateOrderInput } from '@/lib/auth/schemas';
import { isCoatedOrderPaper } from './order-item-material';
import type { ExternalCreateOrderOptions } from '@/lib/order/create-order-options';
import {
  externalOrderPapersForRoute,
  externalOrderWeightOptionsForSelection,
  externalOrderAvailableSpecifications,
  externalOrderDefaultSpecification,
  externalOrderDimensions,
  externalOrderPaperFromType,
  type ExternalOrderCatalogProduct,
} from '@/lib/order/order-item-catalog';
import { catalogPaperFamilyLabel } from '@/lib/order/catalog-pricing-facts';
import { isManualPaperWeight } from '@/lib/order/order-item-availability';

type Item = CreateOrderInput['items'][number];
export type OrderItemSelectionChange =
  | { type: 'route'; value: OrderItemPricingRoute }
  | { type: 'paper'; value: string }
  | { type: 'specification'; value: string }
  | { type: 'weight'; value: number }
  | { type: 'foil'; front: string[]; back: string[] }
  | { type: 'technique'; value: OrderFoilTechnique }
  | { type: 'customSize'; value: boolean }
  | { type: 'dimension'; field: 'actualWidthMm' | 'actualHeightMm'; value: number | null }
  | { type: 'printFoil'; value: 'NONE' | 'PARTIAL' | 'FULL' };
export type OrderItemNormalizationOptions = {
  paperKey?: string;
  resetPaper?: boolean;
  resetSpecification?: boolean;
  preserveCustomSize?: boolean;
  internalMaterialChange?: 'route' | 'paper' | 'weight' | 'specification';
};
/**
 * 建单页与销售工作台共用的款式选择，不涉及价格和写入。
 * 返回 null 表示没有变化：重选当前工单类型时保留全部参数，只有真正更换类型才重新选择尺寸、颜色和材料。
 */
export function orderItemSelectionUpdate(
  current: Item,
  change: OrderItemSelectionChange,
  products: readonly ExternalOrderCatalogProduct[],
  catalog?: ExternalCreateOrderOptions,
): { item: Item; options: OrderItemNormalizationOptions } | null {
  const defaultFoil = catalog?.foilColors[0]?.name ?? '';
  switch (change.type) {
    case 'route': {
      if (change.value === current.pricingRoute) return null;
      const front =
        change.value === OrderItemPricingRoute.COLOR_PRINT || !defaultFoil
          ? []
          : [defaultFoil];
      return {
        item: {
          ...current,
          pricingRoute: change.value,
          manualPaperWeight: undefined,
          customSizeRequested: false,
          frontFoilColors: front,
          backFoilColors: [],
          foilColors: front,
          foilTechnique:
            change.value === OrderItemPricingRoute.COLOR_PRINT
              ? OrderFoilTechnique.NONE
              : OrderFoilTechnique.FLAT,
          hasLocalFoil: change.value === OrderItemPricingRoute.STOCK_BLANK,
          lamination: OrderLamination.NONE,
        },
        options: {
          resetPaper: true,
          resetSpecification: true,
          preserveCustomSize: false,
          internalMaterialChange: 'route',
        },
      };
    }
    case 'paper': {
      const paper = externalOrderPapersForRoute(
        products,
        current.pricingRoute,
        catalog?.papers,
      ).find((paper) => paper.key === change.value);
      if (!paper) return null;
      if (current.pricingRoute === OrderItemPricingRoute.STOCK_BLANK &&
          externalOrderAvailableSpecifications(paper, current.pricingRoute).length === 0) return null;
      const weight =
        externalOrderWeightOptionsForSelection(
          paper,
          current.pricingRoute,
          current.specification ??
            externalOrderDefaultSpecification(products, current.pricingRoute),
        ).find((option) => !option.disabled)?.value ?? current.paperWeightGsm;
      return {
        item: {
          ...current,
          paperWeightGsm: weight,
          manualPaperWeight: undefined,
          lamination:
            current.pricingRoute === OrderItemPricingRoute.COLOR_PRINT &&
            isCoatedOrderPaper(paper.label)
              ? OrderLamination.MATTE
              : OrderLamination.NONE,
        },
        options: {
          paperKey: change.value,
          internalMaterialChange: 'paper',
        },
      };
    }
    case 'weight': {
      const paper = externalOrderPaperFromType(products, current.paperType, catalog?.papers);
      const item = {
        ...current,
        paperType: current.paperType && `${change.value}g${catalogPaperFamilyLabel(current.paperType)}`,
        paperWeightGsm: change.value,
        manualPaperWeight: true,
      };
      return {
        item: { ...item, manualPaperWeight: (paper && isManualPaperWeight(item, paper)) || undefined },
        options: { internalMaterialChange: 'weight' },
      };
    }
    case 'specification':
      return {
        item: { ...current, specification: change.value, customSizeRequested: false },
        options: { internalMaterialChange: 'specification', preserveCustomSize: false },
      };
    case 'foil':
      return {
        item: {
          ...current,
          frontFoilColors: change.front,
          backFoilColors: change.back,
          foilColors: [...new Set([...change.front, ...change.back])],
          isDoubleSided: change.back.length > 0,
          isDoubleColor: change.front.length + change.back.length > 1,
        },
        options: {},
      };
    case 'technique':
      return {
        item: {
          ...current,
          foilTechnique:
            current.foilTechnique === change.value
              ? OrderFoilTechnique.FLAT
              : change.value,
        },
        options: {},
      };
    case 'customSize': {
      const dimensions = externalOrderDimensions(current.specification ?? '');
      return {
        item: {
          ...current,
          customSizeRequested: change.value,
          actualWidthMm: change.value ? null : (dimensions?.widthMm ?? null),
          actualHeightMm: change.value ? null : (dimensions?.heightMm ?? null),
        },
        options: {},
      };
    }
    case 'dimension':
      return current.customSizeRequested
        ? { item: { ...current, [change.field]: change.value }, options: {} }
        : null;
    case 'printFoil': {
      const hasFoil = change.value !== 'NONE';
      const back = hasFoil ? current.backFoilColors : [];
      const front = hasFoil ? [...current.frontFoilColors] : [];
      if (hasFoil && !front.length && !back.length && defaultFoil) front.push(defaultFoil);
      return {
        item: {
          ...current,
          frontFoilColors: front,
          backFoilColors: back,
          foilColors: [...new Set([...front, ...back])],
          foilTechnique: hasFoil
            ? OrderFoilTechnique.FLAT
            : OrderFoilTechnique.NONE,
          hasLocalFoil: change.value === 'PARTIAL',
        },
        options: {},
      };
    }
  }
}

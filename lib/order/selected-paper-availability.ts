import type { Prisma } from '@/generated/prisma/client';
import { OrderItemPricingRoute } from '@/generated/prisma/enums';
import { canonicalizeCreateOrderPaperFact } from '@/lib/price/create-order/canonical-facts';
import { isRetiredPaper } from '@/lib/rules/paper-availability';
import { catalogPaperPricingFacts, isManualCatalogPaperWeight, unavailableCatalogPaper } from './catalog-paper-identity';
import { normalizeCatalogPricingText } from './catalog-pricing-facts';

export type SelectedPaperItem = {
  fig: number | null;
  name: string;
  pricingRoute: OrderItemPricingRoute;
  paperType: string | null;
  paperWeightGsm: number | null;
  manualQuoteReason?: string | null;
  product?: { paperMaterialId: string | null } | null;
};

/**
 * 提交时核对各款所选纸张，返回指明第几款、哪种纸张的提示；全部可用时返回 null。
 * 普通工单与打样共用同一提示。
 */
export async function selectedPaperIssueInTx(
  tx: Prisma.TransactionClient,
  items: readonly SelectedPaperItem[],
): Promise<string | null> {
  if (items.length === 0) return null;

  type PaperAvailabilityRow = {
    id: string;
    name: string;
    specification: string | null;
    isActive: boolean;
    outOfStock: boolean;
  };
  // The caller holds the shared price-snapshot advisory lock. Every supported
  // PAPER identity writer takes its exclusive counterpart, so this full read
  // cannot race create/rename/deactivation or gain a phantom alias.
  const papers = await tx.$queryRaw<PaperAvailabilityRow[]>`
    SELECT
      material."id",
      material."name",
      material."specification",
      material."isActive",
      material."outOfStock"
    FROM "Material" AS material
    WHERE material."category" = 'PAPER'::"MaterialCategory"
  `;
  const paperById = new Map(papers.map((paper) => [paper.id, paper]));
  const invalidSelections: string[] = [];
  const unavailableSelections: string[] = [];
  for (const item of items) {
    const styleLabel = item.fig === null ? item.name : `第 ${item.fig} 款`;
    // 带配置外说明的款式由管理员核价，可以使用目录外的纸张；填写的是目录纸张时仍核对缺货和停用。
    if (item.manualQuoteReason?.trim()) {
      const unavailable = unavailableCatalogPaper(papers, item);
      if (unavailable) unavailableSelections.push(`${styleLabel}纸张“${unavailable.name}”`);
      continue;
    }
    const linkedId = item.product?.paperMaterialId;
    let matches: PaperAvailabilityRow[];
    if (linkedId) {
      const linkedPaper = paperById.get(linkedId);
      matches = linkedPaper ? [linkedPaper] : [];
    } else {
      const submitted = canonicalizeCreateOrderPaperFact(
        item.paperType ?? '',
        item.paperWeightGsm,
      );
      matches = submitted
        ? papers.filter((paper) =>
            catalogPaperPricingFacts(paper).some(
              (fact) =>
                normalizeCatalogPricingText(fact.paperType) ===
                  normalizeCatalogPricingText(submitted.paperType) &&
                fact.paperWeightGsm === submitted.paperWeightGsm,
            ),
          )
        : [];
      // 专版手填克重由报价转人工核价；停用的克重仍按不可用处理。
      if (item.pricingRoute === OrderItemPricingRoute.CUSTOM_SINGLE_FLAT_FOIL && submitted &&
        !isRetiredPaper({ weight: item.paperWeightGsm }) && isManualCatalogPaperWeight(papers, submitted)) continue;
    }
    if (matches.length !== 1) {
      invalidSelections.push(`${styleLabel}纸张目录身份不存在或不唯一`);
      continue;
    }
    const paper = matches[0]!;
    if (!paper.isActive || paper.outOfStock || isRetiredPaper(paper) ||
      isRetiredPaper({ weight: item.paperWeightGsm, paperType: item.paperType })) {
      unavailableSelections.push(`${styleLabel}纸张“${paper.name}”`);
    }
  }
  if (invalidSelections.length > 0) {
    return `${invalidSelections.join('、')}，请重新选择纸张后再提交`;
  }
  if (unavailableSelections.length > 0) {
    return `${unavailableSelections.join('、')}已缺货或停用，请重新选择纸张后再提交`;
  }
  return null;
}

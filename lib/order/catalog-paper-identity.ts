import {
  canonicalizeCreateOrderPaperFact,
  type CanonicalCreateOrderPaperFact,
} from '../price/create-order/canonical-facts';
import {
  catalogPricingFactChoices,
  normalizeCatalogPricingText,
  parseCatalogPaperWeight,
} from './catalog-pricing-facts';

export function catalogPaperPricingFacts(paper: {
  name: string;
  specification: string | null;
}): CanonicalCreateOrderPaperFact[] {
  const configuredWeight =
    parseCatalogPaperWeight(paper.specification) ??
    parseCatalogPaperWeight(paper.name);
  if (configuredWeight === null) return [];
  const facts = [paper.name, paper.specification]
    .filter((value): value is string => Boolean(value?.trim()))
    .flatMap(catalogPricingFactChoices)
    .flatMap((choice) => {
      const fact = canonicalizeCreateOrderPaperFact(choice, configuredWeight);
      return fact ? [fact] : [];
    });
  const byIdentity = new Map(
    facts.map((fact) => [
      `${normalizeCatalogPricingText(fact.paperType)}:${fact.paperWeightGsm}`,
      fact,
    ]),
  );
  return [...byIdentity.values()];
}

export function catalogPaperIdentityKeys(paper: {
  name: string;
  specification: string | null;
}): Set<string> {
  return new Set(catalogPaperPricingFacts(paper).map((fact) =>
    `${normalizeCatalogPricingText(fact.paperType)}:${fact.paperWeightGsm}`,
  ));
}

/**
 * 专版手填克重：该纸名仍有在售纸张，而整个目录（包括停用和缺货的纸张）都没有这个克重。
 * 纸名不在售、克重已停用或缺货时返回 false，由调用方拒绝；返回 true 时必须人工核价。
 */
export function isManualCatalogPaperWeight(
  papers: readonly { name: string; specification: string | null; isActive: boolean; outOfStock: boolean }[],
  submitted: CanonicalCreateOrderPaperFact,
): boolean {
  const paperType = normalizeCatalogPricingText(submitted.paperType);
  const sameName = papers.flatMap((paper) => catalogPaperPricingFacts(paper)
    .filter((fact) => normalizeCatalogPricingText(fact.paperType) === paperType)
    .map((fact) => ({ weight: fact.paperWeightGsm, available: paper.isActive && !paper.outOfStock })));
  return sameName.some((entry) => entry.available) &&
    sameName.every((entry) => entry.weight !== submitted.paperWeightGsm);
}

export function findCatalogPaperIdentityMatches<T extends { name: string; specification: string | null }>(
  papers: readonly T[],
  identity: { name: string; specification: string | null },
): T[] {
  const keys = catalogPaperIdentityKeys(identity);
  return papers.filter((paper) => [...catalogPaperIdentityKeys(paper)].some((key) => keys.has(key)));
}

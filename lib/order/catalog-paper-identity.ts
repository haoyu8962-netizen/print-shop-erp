import {
  canonicalizeCreateOrderPaperFact,
  type CanonicalCreateOrderPaperFact,
} from '../price/create-order/canonical-facts';
import {
  catalogPricingFactChoices,
  normalizeCatalogPricingText,
  parseCatalogPaperWeight,
} from './catalog-pricing-facts';

/** 规格去掉克重后只有尺寸，例如 A4、787×1092mm、12cm。 */
const PAPER_SIZE = /^(?:[ab]\d{1,2})?(?:\d+(?:\.\d+)?(?:mm|cm|毫米|厘米)?(?:[×x*]\d+(?:\.\d+)?(?:mm|cm|毫米|厘米)?)*)?$/iu;

export function catalogPaperPricingFacts(paper: {
  name: string;
  specification: string | null;
}): CanonicalCreateOrderPaperFact[] {
  const configuredWeight =
    parseCatalogPaperWeight(paper.specification) ??
    parseCatalogPaperWeight(paper.name);
  if (configuredWeight === null) return [];
  const factsOf = (label: string | null) => catalogPricingFactChoices(label).flatMap((choice) => {
    const fact = canonicalizeCreateOrderPaperFact(choice, configuredWeight);
    return fact ? [fact] : [];
  });
  const facts = [
    ...factsOf(paper.name),
    ...factsOf(paper.specification).filter((fact) => !PAPER_SIZE.test(fact.paperType)),
  ];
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

export function findCatalogPaperIdentityMatches<T extends { name: string; specification: string | null }>(
  papers: readonly T[],
  identity: { name: string; specification: string | null },
): T[] {
  const keys = catalogPaperIdentityKeys(identity);
  return papers.filter((paper) => [...catalogPaperIdentityKeys(paper)].some((key) => keys.has(key)));
}

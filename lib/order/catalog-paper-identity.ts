import {
  canonicalizeCreateOrderPaperFact,
  type CanonicalCreateOrderPaperFact,
} from '../price/create-order/canonical-facts';
import {
  catalogPricingFactChoices,
  normalizeCatalogPricingText,
  parseCatalogPaperWeight,
} from './catalog-pricing-facts';

const PAPER_WEIGHTS = /(\d+)\s*(?:g|克)(?:sm\b|\/(?:m²|m2\b|㎡|平方米))?/giu;
/** 标准纸幅，或者可带单位的长、宽，例如 A4、787×1092mm、12cm。 */
const PAPER_SIZES = /[ab]\s*\d{1,2}|\d+(?:\.\d+)?\s*(?:mm|cm|毫米|厘米)?(?:\s*[×x*]\s*\d+(?:\.\d+)?\s*(?:mm|cm|毫米|厘米)?)*/giu;

/** 规格是否只有克重和尺寸，先后顺序和标点不限。与登记克重不同的克重仍算其他文字。 */
function isWeightAndSizeOnly(label: string, weight: number): boolean {
  const rest = label
    .replace(PAPER_WEIGHTS, (text, value: string) => Number(value) === weight ? ' ' : text)
    .replace(PAPER_SIZES, ' ');
  return !/[\p{L}\p{N}]/u.test(rest);
}

export function catalogPaperPricingFacts(paper: {
  name: string;
  specification: string | null;
}): CanonicalCreateOrderPaperFact[] {
  const configuredWeight =
    parseCatalogPaperWeight(paper.specification) ??
    parseCatalogPaperWeight(paper.name);
  if (configuredWeight === null) return [];
  const labels = [
    ...catalogPricingFactChoices(paper.name),
    ...catalogPricingFactChoices(paper.specification).filter((label) => !isWeightAndSizeOnly(label, configuredWeight)),
  ];
  const facts = labels.flatMap((label) => {
    const fact = canonicalizeCreateOrderPaperFact(label, configuredWeight);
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

/** 目录中有所填的纸张和克重、但没有一种可供应，且其中有缺货的，返回缺货的纸张。 */
export function outOfStockCatalogPaper<T extends { name: string; specification: string | null; isActive: boolean; outOfStock: boolean }>(
  papers: readonly T[],
  selected: { paperType?: string | null; paperWeightGsm?: number | null },
): T | null {
  const fact = canonicalizeCreateOrderPaperFact(selected.paperType ?? '', selected.paperWeightGsm ?? null);
  if (!fact) return null;
  const key = `${normalizeCatalogPricingText(fact.paperType)}:${fact.paperWeightGsm}`;
  const matches = papers.filter((paper) => catalogPaperIdentityKeys(paper).has(key));
  return matches.every((paper) => !paper.isActive || paper.outOfStock)
    ? matches.find((paper) => paper.outOfStock) ?? null
    : null;
}

export function findCatalogPaperIdentityMatches<T extends { name: string; specification: string | null }>(
  papers: readonly T[],
  identity: { name: string; specification: string | null },
): T[] {
  const keys = catalogPaperIdentityKeys(identity);
  return papers.filter((paper) => [...catalogPaperIdentityKeys(paper)].some((key) => keys.has(key)));
}

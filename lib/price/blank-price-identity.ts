import { catalogPaperIdentityKeys } from '../order/catalog-paper-identity';
import { BLANK_SPECIFICATIONS, blankPaperFact, hasPaperNameSeparator } from './blank-paper';
import { canonicalizeCreateOrderPaperFact, canonicalizeCreateOrderSpecification } from './create-order/canonical-facts';
import { parseCustomerRuleCondition } from './customer-rule-condition';

const MAX_BLANK_PAPER_WEIGHT_GSM = 2000;

export type BlankPriceIdentity = {
  paperType: string;
  paperWeightGsm: number;
  paperLabel: string;
  specification: string;
  specificationKey: (typeof BLANK_SPECIFICATIONS)[number]['key'];
  key: string;
};

/** One canonical identity for persisted rules, matrix cells and order facts. */
export function blankPriceIdentity(input: {
  paperType: string;
  paperWeightGsm?: number | null;
  specification: string;
}): BlankPriceIdentity | null {
  const paper = canonicalizeCreateOrderPaperFact(input.paperType, input.paperWeightGsm);
  const specification = canonicalizeCreateOrderSpecification(input.specification);
  const spec = BLANK_SPECIFICATIONS.find((entry) => entry.label === specification);
  if (!paper || paper.paperWeightGsm > MAX_BLANK_PAPER_WEIGHT_GSM || hasPaperNameSeparator(paper.paperType) || !spec) return null;
  return {
    ...paper, specification: spec.label, specificationKey: spec.key,
    paperLabel: `${paper.paperWeightGsm}g${paper.paperType}`,
    key: `${paper.paperType}\u0000${paper.paperWeightGsm}\u0000${spec.label}`,
  };
}

/** 逐张说明纸张资料为何不能录入空白封单价；价格表展示与保存使用同一判断。 */
export function blankPaperPricingIssues(
  papers: readonly { id: string; name: string; specification: string | null }[],
): Map<string, string | null> {
  const owners = new Map<string, number>();
  for (const paper of papers) {
    for (const key of catalogPaperIdentityKeys(paper)) owners.set(key, (owners.get(key) ?? 0) + 1);
  }
  return new Map(papers.map((paper) => {
    const fact = blankPaperFact(paper);
    if (!fact) return [paper.id, '纸张名称或克重不完整'];
    if (hasPaperNameSeparator(paper.name)) return [paper.id, '纸张名称含斜线或竖线，不能单独定价'];
    if (fact.paperWeightGsm > MAX_BLANK_PAPER_WEIGHT_GSM) return [paper.id, `纸张克重超过 ${MAX_BLANK_PAPER_WEIGHT_GSM}g，不能定价`];
    const keys = catalogPaperIdentityKeys({
      name: `${fact.paperWeightGsm}g${fact.paperType}`, specification: `${fact.paperWeightGsm}g`,
    });
    return [paper.id, [...keys].some((key) => (owners.get(key) ?? 0) > 1) ? '同名同克重纸张重复' : null];
  }));
}

export function blankPriceIdentityFromCondition(value: unknown): BlankPriceIdentity | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  if (!Array.isArray(raw.paperTypes) || raw.paperTypes.length !== 1 ||
      !Array.isArray(raw.specifications) || raw.specifications.length !== 1) return null;
  const condition = parseCustomerRuleCondition(value).condition;
  if (!condition || condition.target !== 'ITEM' || condition.pricingRoutes?.length !== 1 ||
      condition.pricingRoutes[0] !== 'STOCK_BLANK' || condition.paperTypes?.length !== 1 ||
      condition.specifications?.length !== 1) return null;
  return blankPriceIdentity({ paperType: condition.paperTypes[0]!, specification: condition.specifications[0]! });
}

export function blankPriceTriggerCondition(identity: BlankPriceIdentity) {
  return { schemaVersion: 1, target: 'ITEM', pricingRoutes: ['STOCK_BLANK'],
    paperTypes: [identity.paperLabel], specifications: [identity.specification] };
}

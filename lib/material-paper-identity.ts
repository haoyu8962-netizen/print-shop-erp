import type { Prisma } from '../generated/prisma/client';
import { MaterialCategory, ProductCategory } from '../generated/prisma/enums';
import { catalogPaperIdentityKeys, catalogPaperPricingFacts } from './order/catalog-paper-identity';
import { parseCatalogPaperWeight } from './order/catalog-pricing-facts';

type PaperIdentityInput = {
  category: MaterialCategory;
  name: string;
  specification: string | null;
};
type IdentityReadClient = Pick<Prisma.TransactionClient, 'material' | 'product' | 'customerPriceRule' | 'billOfMaterial' | 'orderItem'>;

const DUPLICATE_MESSAGE = '同名同克重纸张已存在，请在纸张管理中使用或检查原记录';
const REFERENCED_MESSAGE = '纸张身份仍被产品、价格、用料或历史订单引用，名称、克重或分类不可直接修改';
const BOM_SPECIFICATION_MESSAGE = '这种纸张已用于空白封用料清单，规格只能填写克重和尺寸，例如 250g A4。请去掉其他文字后再保存';

/**
 * 启用纸张名称的唯一索引。索引建在表达式上，驱动从数据库报错中取到的字段
 * 在第一个右括号处截断，所以除索引名外还要识别这段表达式。
 */
export const ACTIVE_PAPER_NAME_UNIQUE_TARGETS: readonly string[] = [
  'Material_active_paper_name_unique',
  'lower(btrim(name',
];

/** 按唯一索引的名称规则查找其他启用纸张；调用方须已持有价格写入锁。 */
export async function activePaperNameConflict(
  tx: Pick<Prisma.TransactionClient, '$queryRaw'>,
  name: string,
  exceptId: string | null = null,
): Promise<string | null> {
  const [existing] = await tx.$queryRaw<{ code: string; specification: string | null }[]>`
    SELECT code, specification
      FROM "Material"
     WHERE category = 'PAPER' AND "isActive"
       AND lower(btrim(name)) = lower(btrim(${name}))
       AND id IS DISTINCT FROM ${exceptId}
     LIMIT 1`;
  return existing
    ? `已存在同名的启用纸张（编码 ${existing.code}，规格 ${existing.specification ?? '未填写'}），请在名称中写明克重等区别，或先停用原纸张`
    : null;
}

function identityKeys(paper: PaperIdentityInput | null): Set<string> {
  return paper?.category === MaterialCategory.PAPER ? catalogPaperIdentityKeys(paper) : new Set();
}

/** 只按原纸张名称和克重判断，规格里混入的其他纸张名称不算在内。 */
function keepsNamedPaper(previous: PaperIdentityInput, newKeys: Set<string>): boolean {
  const weight = parseCatalogPaperWeight(previous.specification) ?? parseCatalogPaperWeight(previous.name);
  const named = catalogPaperIdentityKeys({ name: previous.name, specification: weight === null ? null : `${weight}g` });
  return [...newKeys].some((key) => named.has(key));
}

/** 计价按纸张名称原文匹配，大小写 X 与乘号是不同的名称。 */
function pricingNames(paper: Pick<PaperIdentityInput, 'name' | 'specification'>): string[] {
  return catalogPaperPricingFacts(paper).map((fact) => `${fact.paperWeightGsm}g${fact.paperType}`);
}

function rulePapers(condition: unknown): { name: string; specification: null }[] {
  if (!condition || typeof condition !== 'object' || Array.isArray(condition)) return [];
  const paperTypes = (condition as Record<string, unknown>).paperTypes;
  if (!Array.isArray(paperTypes)) return [];
  // Reference protection must not disappear because an unrelated condition field is invalid.
  return paperTypes.flatMap((name) => typeof name === 'string' ? [{ name, specification: null }] : []);
}

/** Caller holds acquirePriceRuleSnapshotWriteLock for this read and the ensuing mutation.
 * Existing FK protection remains at the update entry point, including empty identities.
 */
export async function paperIdentityMutationError(
  tx: IdentityReadClient,
  next: PaperIdentityInput,
  previous: (PaperIdentityInput & { id: string }) | null = null,
): Promise<string | null> {
  const oldKeys = identityKeys(previous);
  const newKeys = identityKeys(next);
  const removed = [...oldKeys].filter((key) => !newKeys.has(key));
  const added = [...newKeys].filter((key) => !oldKeys.has(key));
  const newNames = new Set(newKeys.size ? pricingNames(next) : []);
  const removedNames = (previous && oldKeys.size ? pricingNames(previous) : []).filter((name) => !newNames.has(name));
  if (!removed.length && !added.length && !removedNames.length && previous?.category === next.category) return null;
  if (previous && (removed.length || added.length || previous.category !== next.category) &&
      await tx.billOfMaterial.count({ where: { blankPaperMaterialId: previous.id } }) > 0) {
    // 用料清单按唯一一种纸张估算，保存后仍须只表示这一种纸张。
    if (previous.category !== next.category || (removed.length && !keepsNamedPaper(previous, newKeys))) return REFERENCED_MESSAGE;
    if (newKeys.size > 1) return BOM_SPECIFICATION_MESSAGE;
  }
  if (!oldKeys.size && !newKeys.size) return null;

  const papers = await tx.material.findMany({
    where: { category: MaterialCategory.PAPER, ...(previous ? { id: { not: previous.id } } : {}) },
    select: { name: true, specification: true },
  });
  const remainingKeys = new Set(papers.flatMap((paper) => [...catalogPaperIdentityKeys(paper)]));
  const entersPaper = next.category === MaterialCategory.PAPER && previous?.category !== MaterialCategory.PAPER;
  if ((added.length || entersPaper) && [...newKeys].some((key) => remainingKeys.has(key))) return DUPLICATE_MESSAGE;

  // Removing one duplicate is safe only while another PAPER still represents the identity.
  const protectedKeys = new Set(removed.filter((key) => !remainingKeys.has(key)));
  const remainingNames = new Set(papers.flatMap(pricingNames));
  const protectedNames = new Set(removedNames.filter((name) => !remainingNames.has(name)));
  if (!protectedKeys.size && !protectedNames.size) return null;

  const rules = await tx.customerPriceRule.findMany({
    select: { triggerCondition: true },
  });
  if (rules.flatMap((rule) => rulePapers(rule.triggerCondition)).some((paper) =>
    pricingNames(paper).some((name) => protectedNames.has(name)) ||
    [...catalogPaperIdentityKeys(paper)].some((key) => protectedKeys.has(key)))) return REFERENCED_MESSAGE;
  if (!protectedKeys.size) return null;

  const products = await tx.product.findMany({
    where: { category: { in: [ProductCategory.BLANK_STOCK, ProductCategory.COLOR_PRINT] } },
    select: { paperType: true, weight: true },
  });
  if (products.some((product) => [...catalogPaperIdentityKeys({
    name: product.paperType ?? '',
    specification: product.weight === null ? null : `${product.weight}g`,
  })].some((key) => protectedKeys.has(key)))) return REFERENCED_MESSAGE;

  const historicalItems = await tx.orderItem.findMany({
    where: { paperType: { not: null } }, select: { paperType: true, paperWeightGsm: true },
  });
  return historicalItems.some((item) => [...catalogPaperIdentityKeys({
    name: item.paperType ?? '', specification: item.paperWeightGsm === null ? null : `${item.paperWeightGsm}g`,
  })].some((key) => protectedKeys.has(key))) ? REFERENCED_MESSAGE : null;
}

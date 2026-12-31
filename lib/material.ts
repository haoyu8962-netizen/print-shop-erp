import { isRetiredPaper, RETIRED_PAPER_MESSAGE } from '@/lib/rules/paper-availability';
import { catalogPaperIdentityKeys } from '@/lib/order/catalog-paper-identity';
import { orderFoilColorOptions } from '@/lib/order/foil-color-identity';
import {
  MaterialCategory,
  Prisma,
  type Material,
} from '../generated/prisma/client';
import {
  paginatedResult,
  paginationWindow,
  type PaginatedResult,
  type SortDirection,
} from './admin/table';
import { db } from './db';
import { reserveCustomBusinessCode, resolveBusinessCode } from './business-code';
import { parseCatalogPaperWeight } from './order/catalog-pricing-facts';
import { hasPaperNameSeparator } from './price/blank-paper';
import { acquirePriceRuleSnapshotWriteLock } from './price/rule-snapshot-lock';
import { activePaperNameConflict, paperIdentityMutationError } from './material-paper-identity';

export { MATERIAL_CATEGORY_LABELS } from './material-labels';

export class MaterialInvariantError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MaterialInvariantError';
  }
}

export class MaterialUnitChangeError extends MaterialInvariantError {
  constructor(message: string) {
    super(message);
    this.name = 'MaterialUnitChangeError';
  }
}

export class MaterialNameConflictError extends MaterialInvariantError {
  constructor(message: string) {
    super(message);
    this.name = 'MaterialNameConflictError';
  }
}

export type MaterialSummary = Pick<
  Material,
  | 'id'
  | 'code'
  | 'name'
  | 'category'
  | 'specification'
  | 'unit'
  | 'searchPinyin'
  | 'searchPinyinInitials'
  | 'outOfStock'
  | 'isActive'
  | 'createdAt'
  | 'updatedAt'
>;

/** 新建工单纸张选择器的稳定、最小返回结构。 */
export type PaperOrderOption = Pick<
  Material,
  'id' | 'code' | 'name' | 'specification' | 'unit'
>;

/**
 * 外部销售建单使用的纸张事实。`weight` 只从纸张配置解析；无法解析时
 * 保持 null，让上层转人工核价，绝不猜测默认克重。
 */
export type ExternalCreateOrderPaperOption = Pick<
  Material,
  | 'id'
  | 'code'
  | 'name'
  | 'specification'
  | 'unit'
  | 'outOfStock'
  | 'sortOrder'
> & {
  weight: number | null;
};

/** 外部销售建单的烫金色配置；色板和值均由 FOIL 物料提供。 */
export type ExternalCreateOrderFoilOption = Pick<
  Material,
  'id' | 'code' | 'name' | 'displayColor' | 'displayImage' | 'sortOrder'
>;

export type CreateOrderMaterialReadClient = Pick<
  Prisma.TransactionClient,
  'material'
>;

export const MATERIAL_LIST_SORT_KEYS = [
  'default',
  'code',
  'name',
  'category',
  'updatedAt',
] as const;

export type MaterialListSortKey = (typeof MATERIAL_LIST_SORT_KEYS)[number];

const MATERIAL_SELECT = {
  id: true,
  code: true,
  name: true,
  category: true,
  specification: true,
  unit: true,
  searchPinyin: true,
  searchPinyinInitials: true,
  outOfStock: true,
  isActive: true,
  createdAt: true,
  updatedAt: true,
} as const;

function normalizeSearchQuery(q?: string | null): string | null {
  const trimmed = q?.trim();
  return trimmed ? trimmed.slice(0, 80) : null;
}

function materialSearchFilter(
  q?: string | null,
  category?: MaterialCategory,
  excludeCategory?: MaterialCategory,
): Prisma.MaterialWhereInput | undefined {
  const query = normalizeSearchQuery(q);
  const categoryFilter: Prisma.MaterialWhereInput = category
    ? { category }
    : excludeCategory
      ? { category: { not: excludeCategory } }
      : {};
  if (!query) {
    return category || excludeCategory ? categoryFilter : undefined;
  }
  return {
    ...categoryFilter,
    OR: [
      { code: { contains: query, mode: 'insensitive' as const } },
      { name: { contains: query, mode: 'insensitive' as const } },
      { specification: { contains: query, mode: 'insensitive' as const } },
      { unit: { contains: query, mode: 'insensitive' as const } },
      { searchPinyin: { contains: query, mode: 'insensitive' as const } },
      { searchPinyinInitials: { contains: query, mode: 'insensitive' as const } },
    ],
  };
}

function materialListOrderBy(
  sort: MaterialListSortKey,
  direction: SortDirection,
): Prisma.MaterialOrderByWithRelationInput[] {
  switch (sort) {
    case 'code':
      return [{ code: direction }, { id: 'asc' }];
    case 'name':
      return [{ name: direction }, { id: 'asc' }];
    case 'category':
      return [{ category: direction }, { name: 'asc' }, { id: 'asc' }];
    case 'updatedAt':
      return [{ updatedAt: direction }, { id: 'asc' }];
    default:
      return [
        { isActive: 'desc' },
        { category: 'asc' },
        { name: 'asc' },
        { id: 'asc' },
      ];
  }
}

export async function listMaterialsPage(opts: {
  q?: string | null;
  category?: MaterialCategory;
  excludeCategory?: MaterialCategory;
  page: number;
  pageSize: number;
  sort: MaterialListSortKey;
  direction: SortDirection;
}): Promise<PaginatedResult<MaterialSummary>> {
  const where = materialSearchFilter(
    opts.q,
    opts.category,
    opts.excludeCategory,
  );
  const total = await db.material.count({ where });
  const window = paginationWindow(total, opts.page, opts.pageSize);
  const rows = await db.material.findMany({
    where,
    select: MATERIAL_SELECT,
    orderBy: materialListOrderBy(opts.sort, opts.direction),
    skip: window.skip,
    take: window.take,
  });
  return paginatedResult(rows, total, window);
}

export async function listActivePaperOrderOptions(): Promise<
  PaperOrderOption[]
> {
  const rows = await db.material.findMany({
    where: { category: MaterialCategory.PAPER, isActive: true },
    select: {
      id: true,
      code: true,
      name: true,
      specification: true,
      unit: true,
    },
    orderBy: [{ name: 'asc' }, { specification: 'asc' }, { id: 'asc' }],
  });
  return rows.filter((row) => !isRetiredPaper(row));
}

function configuredPaperWeight(row: {
  name: string;
  specification: string | null;
}): number | null {
  const parsed =
    parseCatalogPaperWeight(row.specification) ??
    parseCatalogPaperWeight(row.name);
  return parsed !== null && parsed <= 2_000 ? parsed : null;
}

export async function listExternalCreateOrderPaperOptions(
  client: CreateOrderMaterialReadClient = db,
): Promise<ExternalCreateOrderPaperOption[]> {
  const rows = await client.material.findMany({
    where: { category: MaterialCategory.PAPER, isActive: true },
    select: {
      id: true,
      code: true,
      name: true,
      specification: true,
      unit: true,
      outOfStock: true,
      sortOrder: true,
    },
    orderBy: [
      { sortOrder: 'asc' },
      { name: 'asc' },
      { specification: 'asc' },
      { id: 'asc' },
    ],
  });

  return rows.filter((row) => !isRetiredPaper(row)).map((row) => ({
    ...row,
    weight: configuredPaperWeight(row),
  }));
}

export async function listExternalCreateOrderFoilOptions(
  client: CreateOrderMaterialReadClient = db,
): Promise<ExternalCreateOrderFoilOption[]> {
  const materials = await client.material.findMany({
    where: { category: MaterialCategory.FOIL, isActive: true },
    select: {
      id: true,
      code: true,
      name: true,
      displayColor: true,
      displayImage: true,
      sortOrder: true,
    },
    orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }, { id: 'asc' }],
  });
  return orderFoilColorOptions(materials);
}

export async function getMaterialSummary(
  id: string,
): Promise<MaterialSummary | null> {
  return db.material.findUnique({ where: { id }, select: MATERIAL_SELECT });
}

export type CreateMaterialData = {
  code: string | null;
  name: string;
  category: MaterialCategory;
  specification: string | null;
  unit: string;
};

export type UpdateMaterialData = Omit<CreateMaterialData, 'code'> & {
  code: string;
};

export const MATERIAL_UNIT_IMMUTABLE_MESSAGE =
  '计量单位决定业务数量的含义，物料创建后不能修改；如需使用新单位，请新建物料。';

/** 已有的含斜线名称可以原样保留，新填写的纸张名称只能表示一种纸张。 */
function assertSinglePaperName(
  next: { category: MaterialCategory; name: string },
  previous: { category: MaterialCategory; name: string } | null,
): void {
  if (next.category !== MaterialCategory.PAPER || !hasPaperNameSeparator(next.name)) return;
  if (previous?.category === next.category && previous.name === next.name) return;
  throw new MaterialInvariantError('纸张名称不能包含斜线或竖线，请为每种纸张分别建立资料');
}

type PaperIdentity = Pick<MaterialSummary, 'category' | 'name' | 'specification'>;

/** 停用克重不能新建，也不能由其他纸张改成；已有的这类纸张仍可维护其他资料。 */
function assertPaperWeightAvailable(next: PaperIdentity, previous: PaperIdentity | null): void {
  if (next.category !== MaterialCategory.PAPER || !isRetiredPaper(next)) return;
  if (previous?.category === next.category && isRetiredPaper(previous)) {
    const previousKeys = catalogPaperIdentityKeys(previous);
    if ([...catalogPaperIdentityKeys(next)].every((key) => previousKeys.has(key))) return;
  }
  throw new MaterialInvariantError(RETIRED_PAPER_MESSAGE);
}

async function assertActivePaperNameAvailable(
  tx: Prisma.TransactionClient,
  name: string,
  exceptId: string | null = null,
): Promise<void> {
  const conflict = await activePaperNameConflict(tx, name, exceptId);
  if (conflict) throw new MaterialNameConflictError(conflict);
}

export async function createMaterial(
  data: CreateMaterialData,
): Promise<MaterialSummary> {
  assertSinglePaperName(data, null);
  assertPaperWeightAvailable(data, null);
  const code = await resolveBusinessCode('MATERIAL', data.code);
  return db.$transaction(async (tx) => {
    await acquirePriceRuleSnapshotWriteLock(tx);
    const identityError = await paperIdentityMutationError(tx, data);
    if (identityError) throw new MaterialInvariantError(identityError);
    if (data.category === MaterialCategory.PAPER) await assertActivePaperNameAvailable(tx, data.name);
    return tx.material.create({
      data: {
        code,
        name: data.name,
        category: data.category,
        specification: data.specification,
        unit: data.unit,
        isActive: true,
      },
      select: MATERIAL_SELECT,
    });
  });
}

export async function updateMaterial(
  id: string,
  data: UpdateMaterialData,
): Promise<MaterialSummary> {
  return db.$transaction(async (tx) => {
    await acquirePriceRuleSnapshotWriteLock(tx);
    const target = await tx.material.findUnique({
      where: { id },
      select: MATERIAL_SELECT,
    });
    if (!target) throw new MaterialInvariantError('目标物料不存在');
    if (target.unit !== data.unit) {
      throw new MaterialUnitChangeError(MATERIAL_UNIT_IMMUTABLE_MESSAGE);
    }
    assertSinglePaperName(data, target);
    assertPaperWeightAvailable(data, target);

    if (
      target.category === MaterialCategory.PAPER &&
      (target.name !== data.name ||
        target.specification !== data.specification ||
        target.category !== data.category) &&
      (await tx.product.count({ where: { paperMaterialId: id } })) > 0
    ) {
      throw new MaterialInvariantError(
        '纸张已用于历史产品，名称、克重或分类不可直接修改；请新增纸张并配置价格',
      );
    }

    const identityError = await paperIdentityMutationError(tx, data, target);
    if (identityError) throw new MaterialInvariantError(identityError);
    if (
      target.isActive && data.category === MaterialCategory.PAPER &&
      (target.category !== data.category || target.name !== data.name)
    ) {
      await assertActivePaperNameAvailable(tx, data.name, id);
    }
    if (target.code !== data.code) await reserveCustomBusinessCode('MATERIAL', data.code, tx);

    return tx.material.update({
      where: { id },
      data: {
        code: data.code,
        name: data.name,
        category: data.category,
        specification: data.specification,
        // Unit is an identity-level quantity contract, not editable metadata.
        // It is deliberately omitted even after the equality check above, so a
        // basic-details update can never write it back.
      },
      select: MATERIAL_SELECT,
    });
  });
}

export async function setMaterialActive(
  id: string,
  isActive: boolean,
): Promise<MaterialSummary> {
  return db.$transaction(async (tx) => {
    await acquirePriceRuleSnapshotWriteLock(tx);
    const target = await tx.material.findUnique({
      where: { id },
      select: MATERIAL_SELECT,
    });
    if (!target) throw new MaterialInvariantError('目标物料不存在');
    if (isActive && target.category === MaterialCategory.PAPER && isRetiredPaper(target)) {
      throw new MaterialInvariantError(RETIRED_PAPER_MESSAGE);
    }
    if (target.isActive === isActive) return target;
    if (isActive && target.category === MaterialCategory.PAPER) {
      await assertActivePaperNameAvailable(tx, target.name, id);
    }

    return tx.material.update({
      where: { id },
      data: { isActive },
      select: MATERIAL_SELECT,
    });
  });
}

/** 纸张缺货标记。缺货的纸张仍在目录中显示，新工单不能选用，已选用的不能提交。 */
export async function setPaperOutOfStock(
  id: string,
  outOfStock: boolean,
): Promise<MaterialSummary> {
  return db.$transaction(async (tx) => {
    await acquirePriceRuleSnapshotWriteLock(tx);
    const target = await tx.material.findUnique({
      where: { id },
      select: MATERIAL_SELECT,
    });
    if (!target || target.category !== MaterialCategory.PAPER) {
      throw new MaterialInvariantError('目标纸张不存在或不属于纸张分类');
    }
    if (target.outOfStock === outOfStock) return target;

    return tx.material.update({
      where: { id },
      data: { outOfStock },
      select: MATERIAL_SELECT,
    });
  });
}

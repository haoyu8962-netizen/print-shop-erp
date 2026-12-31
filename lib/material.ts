import { acquireWarehouseStockLock } from '@/lib/warehouse-coordination';
import { isRetiredPaper, RETIRED_PAPER_MESSAGE } from '@/lib/rules/paper-availability';
import { catalogPaperIdentityKeys } from '@/lib/order/catalog-paper-identity';
import { orderFoilColorOptions } from '@/lib/order/foil-color-identity';
import { createHash } from 'node:crypto';
import Decimal from 'decimal.js';
import {
  MaterialCategory,
  Prisma,
  TxDirection,
  type Material,
  type MaterialLocationStock,
  type MaterialTransaction,
} from '../generated/prisma/client';
import {
  paginatedResult,
  paginationWindow,
  type PaginatedResult,
  type SortDirection,
} from './admin/table';
import { db } from './db';
import { reserveCustomBusinessCode, resolveBusinessCode } from './business-code';
import { dispatchNotification } from './notification/dispatch';
import { enqueueNotificationInTransaction } from './notification/transactional-outbox';
import type { EnqueueClient } from './background-jobs/repository';
import { sortBySearchRelevance } from './search-ranking';
import { parseCatalogPaperWeight } from './order/catalog-pricing-facts';
import { hasPaperNameSeparator } from './price/blank-paper';
import { acquirePriceRuleSnapshotWriteLock } from './price/rule-snapshot-lock';
import { materialStockAlertForCrossing } from './material-stock-alert';
import { exceedsStockQuantityMax, STOCK_QUANTITY_MAX } from './stock-quantity-limit';
import { activePaperNameConflict, paperIdentityMutationError } from './material-paper-identity';

export { MATERIAL_CATEGORY_LABELS } from './material-labels';

export class MaterialInvariantError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MaterialInvariantError';
  }
}

export class LocationStockShortageError extends MaterialInvariantError {
  /** 所选库位的现有数量，两位小数。 */
  constructor(readonly available: string) {
    super('库存不足，不能出库到负数');
  }
}

export class StockLocationInactiveError extends MaterialInvariantError {
  constructor() {
    super('库位或所属仓库已停用');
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
  | 'currentStock'
  | 'safetyStock'
  | 'averageCost'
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

export type MaterialTransactionSummary = Pick<
  MaterialTransaction,
  | 'id'
  | 'materialId'
  | 'warehouseId'
  | 'locationId'
  | 'direction'
  | 'quantity'
  | 'reasonType'
  | 'purchaseReceiptItemId'
  | 'unitCost'
  | 'remark'
  | 'operatorId'
  | 'occurredAt'
  | 'createdAt'
>;

export type MaterialLocationStockSummary = Pick<
  MaterialLocationStock,
  'id' | 'materialId' | 'warehouseId' | 'locationId' | 'currentStock'
> & {
  warehouse: { code: string; name: string };
  location: { code: string; name: string };
};

export const MATERIAL_LIST_SORT_KEYS = [
  'default',
  'code',
  'name',
  'category',
  'currentStock',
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
  currentStock: true,
  safetyStock: true,
  averageCost: true,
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

export async function listMaterials(
  opts: { q?: string | null; category?: MaterialCategory } = {},
): Promise<MaterialSummary[]> {
  const query = normalizeSearchQuery(opts.q);
  const rows = await db.material.findMany({
    where: materialSearchFilter(query, opts.category),
    select: MATERIAL_SELECT,
    orderBy: [{ isActive: 'desc' }, { category: 'asc' }, { name: 'asc' }],
  });
  return sortBySearchRelevance(rows, query, (row) => ({
    fields: [row.code, row.name, row.specification, row.unit],
    pinyinFields: [row.searchPinyin, row.searchPinyinInitials],
  }));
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
    case 'currentStock':
      return [{ currentStock: direction }, { id: 'asc' }];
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

/**
 * 物料详情页同时显示的总库存和库位明细。两次查询用同一个可重复读事务，
 * 期间提交的出入库不会只反映在其中一处。
 */
export async function getMaterialStockDetail(
  id: string,
): Promise<{ material: MaterialSummary; locationStocks: MaterialLocationStockSummary[] } | null> {
  return db.$transaction(async (tx) => {
    const material = await tx.material.findUnique({ where: { id }, select: MATERIAL_SELECT });
    if (!material) return null;
    const locationStocks = await tx.materialLocationStock.findMany({
      where: { materialId: id },
      select: {
        id: true,
        materialId: true,
        warehouseId: true,
        locationId: true,
        currentStock: true,
        warehouse: { select: { code: true, name: true } },
        location: { select: { code: true, name: true } },
      },
      orderBy: [
        { warehouse: { isDefault: 'desc' } },
        { warehouse: { code: 'asc' } },
        { location: { isDefault: 'desc' } },
        { location: { code: 'asc' } },
      ],
    });
    return { material, locationStocks };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
}

export type CreateMaterialData = {
  code: string | null;
  name: string;
  category: MaterialCategory;
  specification: string | null;
  unit: string;
  safetyStock: string | null;
  averageCost: string | null;
};

export type UpdateMaterialData = Omit<CreateMaterialData, 'code'> & {
  code: string;
};

export const MATERIAL_UNIT_IMMUTABLE_MESSAGE =
  '计量单位决定库存与业务数量的含义，物料创建后不能修改；如需使用新单位，请新建物料。';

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

/** 停用克重不能新建，也不能由其他纸张改成；已有的这类纸张仍可维护库存、成本等资料。 */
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
        safetyStock: data.safetyStock,
        averageCost: data.averageCost,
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
        // basic-details update can never write it back or race a quantity fact.
        safetyStock: data.safetyStock,
        averageCost: data.averageCost,
      },
      select: MATERIAL_SELECT,
    });
  });
}

export async function listActiveBomsUsingMaterial(id: string) {
  return db.billOfMaterial.findMany({
    where: { isActive: true, OR: [{ blankPaperMaterialId: id }, { items: { some: { materialId: id } } }] },
    select: { id: true, name: true },
    orderBy: [{ name: 'asc' }, { id: 'asc' }],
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

export type CreateMaterialTransactionData = {
  idempotencyKey?: string;
  requestFingerprint?: string;
  materialId: string;
  locationId?: string | null;
  direction: TxDirection;
  quantity: string;
  reasonType: string;
  purchaseReceiptItemId?: string | null;
  stockTransferId?: string | null;
  inventoryCountItemId?: string | null;
  unitCost: string | null;
  remark: string | null;
  operatorId: string;
  /** 所属单据的业务时间；收货、取消收货和调拨传入单据时间，流水与单据计入同一业务日。缺省为写入时间。 */
  occurredAt?: Date;
};

// STOCK_ALERT（SPEC §8.1）payload。跨越检测：仅当本次变动把库存从
// >=安全库存 带到 <安全库存 时才携带——持续低位的后续出库不重复告警，
// 库存回补后再次跌破会重新触发。推送必须由事务外的调用方 dispatch
// （applyMaterialStockMovement 跑在 tx 内，tx 回滚时不能已发消息）。
export type MaterialStockAlert = {
  materialName: string;
  currentStock: string; // toFixed(2)，保尾零与库存 UI / Decimal(12,2) 一致
  safetyStock: string;
};

export type MaterialStockMovementResult = {
  material: MaterialSummary;
  transaction: MaterialTransactionSummary;
  stockAlert: MaterialStockAlert | null;
};

type StockTxClient = {
  $queryRaw: <T = unknown>(
    strings: TemplateStringsArray,
    ...values: unknown[]
  ) => Promise<T>;
  $executeRaw: (
    strings: TemplateStringsArray,
    ...values: unknown[]
  ) => Promise<unknown>;
  warehouseLocation: {
    findUnique: (args: unknown) => Promise<{
      id: string;
      warehouseId: string;
      isActive: boolean;
      warehouse: { id: string; isActive: boolean };
    } | null>;
    findFirst: (args: unknown) => Promise<{
      id: string;
      warehouseId: string;
      isActive: boolean;
      warehouse: { id: string; isActive: boolean };
    } | null>;
  };
  material: {
    update: (args: unknown) => Promise<MaterialSummary>;
  };
  materialLocationStock: {
    update: (args: unknown) => Promise<unknown>;
  };
  materialTransaction: {
    create: (args: unknown) => Promise<MaterialTransactionSummary>;
  };
};

type ResolvedStockLocation = {
  warehouseId: string;
  locationId: string;
};

async function resolveStockLocation(
  tx: StockTxClient,
  locationId?: string | null,
): Promise<ResolvedStockLocation> {
  const select = {
    id: true,
    warehouseId: true,
    isActive: true,
    warehouse: { select: { id: true, isActive: true } },
  };
  const location = locationId
    ? await tx.warehouseLocation.findUnique({
        where: { id: locationId },
        select,
      })
    : await tx.warehouseLocation.findFirst({
        where: {
          isActive: true,
          isDefault: true,
          warehouse: { isActive: true, isDefault: true },
        },
        select,
        orderBy: { createdAt: 'asc' },
      });

  if (!location) {
    throw new MaterialInvariantError(
      locationId ? '库位不存在' : '默认仓库库位不存在',
    );
  }
  if (!location.isActive || !location.warehouse.isActive) {
    throw new StockLocationInactiveError();
  }
  return { warehouseId: location.warehouseId, locationId: location.id };
}

export async function applyMaterialStockMovement(
  tx: unknown,
  data: CreateMaterialTransactionData,
): Promise<MaterialStockMovementResult> {
  const txClient = tx as StockTxClient;
  const quantity = new Decimal(data.quantity);
  if (!quantity.isFinite() || quantity.lte(0)) {
    throw new MaterialInvariantError('出入库数量必须大于 0');
  }

  const location = await resolveStockLocation(txClient, data.locationId);

  const locked = await txClient.$queryRaw<
    { id: string; currentStock: Decimal.Value }[]
  >`SELECT id, "currentStock" AS "currentStock" FROM "Material" WHERE id = ${data.materialId} FOR NO KEY UPDATE`;

  if (locked.length === 0) {
    throw new MaterialInvariantError('目标物料不存在');
  }

  await txClient.$executeRaw`
    INSERT INTO "MaterialLocationStock" (
      id, "materialId", "warehouseId", "locationId", "currentStock", "createdAt", "updatedAt"
    ) VALUES (
      'mls_' || md5(${data.materialId} || ':' || ${location.locationId}),
      ${data.materialId},
      ${location.warehouseId},
      ${location.locationId},
      0,
      NOW(),
      NOW()
    )
    ON CONFLICT ("materialId", "locationId") DO NOTHING
  `;

  const lockedLocation = await txClient.$queryRaw<
    { id: string; currentStock: Decimal.Value }[]
  >`SELECT id, "currentStock" AS "currentStock"
      FROM "MaterialLocationStock"
     WHERE "materialId" = ${data.materialId}
       AND "locationId" = ${location.locationId}
     FOR UPDATE`;

  if (lockedLocation.length === 0) {
    throw new MaterialInvariantError('物料库位库存初始化失败');
  }

  const current = new Decimal(locked[0]!.currentStock);
  const locationCurrent = new Decimal(lockedLocation[0]!.currentStock);
  const next =
    data.direction === TxDirection.IN
      ? current.plus(quantity)
      : current.minus(quantity);
  const nextLocation =
    data.direction === TxDirection.IN
      ? locationCurrent.plus(quantity)
      : locationCurrent.minus(quantity);

  if (next.lt(0) || nextLocation.lt(0)) {
    throw new LocationStockShortageError(locationCurrent.toFixed(2));
  }
  if (data.direction === TxDirection.IN && exceedsStockQuantityMax(next)) {
    throw new MaterialInvariantError(
      `入库后该物料库存合计为 ${next.toFixed(2)}，超过可保存的上限 ${STOCK_QUANTITY_MAX}，本次未入库。请核对数量后重试`,
    );
  }

  // Location stock is authoritative. Its database trigger synchronizes the
  // Material.currentStock summary before the guarded summary update below.
  // Keeping these writes sequential prevents the summary guard from observing
  // the old location balance under real PostgreSQL scheduling.
  await txClient.materialLocationStock.update({
    where: { id: lockedLocation[0]!.id },
    data: { currentStock: nextLocation.toFixed(2) },
    select: { id: true },
  });

  const [material, transaction] = await Promise.all([
    txClient.material.update({
      where: { id: data.materialId },
      data: { currentStock: next.toFixed(2) },
      select: MATERIAL_SELECT,
    }),
    txClient.materialTransaction.create({
      data: {
        idempotencyKey: data.idempotencyKey,
        requestFingerprint: data.requestFingerprint,
        materialId: data.materialId,
        warehouseId: location.warehouseId,
        locationId: location.locationId,
        direction: data.direction,
        quantity: quantity.toFixed(2),
        reasonType: data.reasonType,
        purchaseReceiptItemId: data.purchaseReceiptItemId,
        stockTransferId: data.stockTransferId,
        inventoryCountItemId: data.inventoryCountItemId,
        unitCost: data.unitCost,
        remark: data.remark,
        operatorId: data.operatorId,
        ...(data.occurredAt ? { occurredAt: data.occurredAt } : {}),
      },
      select: {
        id: true,
        materialId: true,
        warehouseId: true,
        locationId: true,
        direction: true,
        quantity: true,
        reasonType: true,
        purchaseReceiptItemId: true,
        unitCost: true,
        remark: true,
        operatorId: true,
        occurredAt: true,
        createdAt: true,
      },
    }),
  ]);

  const stockAlert = materialStockAlertForCrossing({
    materialName: material.name,
    before: current,
    after: next,
    safetyStock: material.safetyStock,
  });

  return { material, transaction, stockAlert };
}

function manualMaterialRequestFingerprint(data: CreateMaterialTransactionData): string {
  return createHash('sha256').update(JSON.stringify({
    materialId: data.materialId,
    locationId: data.locationId ?? null,
    direction: data.direction,
    quantity: new Decimal(data.quantity).toFixed(2),
    reasonType: data.reasonType,
    unitCost: data.unitCost == null ? null : new Decimal(data.unitCost).toFixed(4),
    remark: data.remark,
    operatorId: data.operatorId,
    purchaseReceiptItemId: data.purchaseReceiptItemId ?? null,
    stockTransferId: data.stockTransferId ?? null,
    inventoryCountItemId: data.inventoryCountItemId ?? null,
  })).digest('hex');
}

export async function createMaterialTransaction(
  data: CreateMaterialTransactionData & { idempotencyKey: string },
): Promise<MaterialStockMovementResult> {
  const idempotencyKey = data.idempotencyKey?.trim();
  if (!idempotencyKey || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(idempotencyKey)) {
    throw new MaterialInvariantError('出入库请求无效，请刷新页面后重试');
  }
  const requestFingerprint = manualMaterialRequestFingerprint(data);
  let notificationQueued = false;
  const result = await db.$transaction(async (tx) => {
    await acquireWarehouseStockLock(tx);
    // Lock the request before the material, so concurrent delivery of one
    // command can only observe and return the first committed ledger entry.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`print-shop-erp:manual-stock:${idempotencyKey}`}))`;
    const existing = await tx.materialTransaction.findUnique({
      where: { idempotencyKey },
      include: { material: { select: MATERIAL_SELECT } },
    });
    if (existing) {
      if (existing.requestFingerprint !== requestFingerprint) {
        throw new MaterialInvariantError('出入库请求与原记录不一致，请刷新页面后重新核对');
      }
      return { material: existing.material, transaction: existing, stockAlert: null };
    }
    const movement = await applyMaterialStockMovement(tx, { ...data, idempotencyKey, requestFingerprint });
    if (movement.stockAlert) {
      notificationQueued = await enqueueNotificationInTransaction(
        tx as unknown as EnqueueClient,
        'STOCK_ALERT',
        movement.stockAlert,
        {
          dedupeKey: `notification:STOCK_ALERT:${movement.transaction.id}`,
        },
      );
    }
    return movement;
  });
  if (result.stockAlert && !notificationQueued) {
    await dispatchNotification('STOCK_ALERT', result.stockAlert, {
      dedupeKey: `notification:STOCK_ALERT:${result.transaction.id}`,
    });
  }
  return result;
}

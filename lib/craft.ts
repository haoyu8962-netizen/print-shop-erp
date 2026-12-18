import { type Craft } from '../generated/prisma/client';
import { WorkerType, type MachineType } from '../generated/prisma/enums';
import { resolveBusinessCode } from './business-code';
import { CRAFT_MACHINE_TYPES, craftMachineTypes } from './craft-machine-types';
import { usesCraftMachineTypes } from './production/progress-materializer';
import { db } from './db';
import {
  paginatedResult,
  paginationWindow,
  type PaginatedResult,
} from './admin/table';
import { acquirePriceRuleSnapshotWriteLock } from './price/rule-snapshot-lock';
import {
  isRetiredCraft,
  RETIRED_CRAFT_CODES,
} from './rules/retired-catalog';

export { isRetiredCraft } from './rules/retired-catalog';

// Thrown when a mutation is refused for a reason the UI should surface,
// not a generic 500. Same pattern as AccountInvariantError in lib/account.ts.
export class CraftInvariantError extends Error {
  constructor(message: string, readonly field?: 'machineTypes') {
    super(message);
    this.name = 'CraftInvariantError';
  }
}

export type CraftSummary = Pick<
  Craft,
  | 'id'
  | 'name'
  | 'code'
  | 'isOutsource'
  | 'defaultWorkerType'
  | 'defaultMachineType'
  | 'inHouseMachineTypes'
  | 'sortOrder'
  | 'isActive'
  | 'createdAt'
  | 'updatedAt'
>;

export type CraftOrderOption = Pick<
  Craft,
  'id' | 'name' | 'code' | 'isOutsource'
> & {
  isLowFrequency: boolean;
};

const LOW_FREQUENCY_SORT_ORDER = 900;

const SUMMARY_SELECT = {
  id: true,
  name: true,
  code: true,
  isOutsource: true,
  defaultWorkerType: true,
  defaultMachineType: true,
  inHouseMachineTypes: true,
  sortOrder: true,
  isActive: true,
  createdAt: true,
  updatedAt: true,
} as const;

type MachineTypeTarget = Pick<
  Craft,
  'code' | 'defaultWorkerType' | 'defaultMachineType' | 'inHouseMachineTypes'
>;

/**
 * 核对并生成要写入的生产机型；没有变化时返回空对象。
 * 厂内工艺必须有机型，否则新工单没有可安排的师傅。已有机型不能清空：改回外协后，
 * 已投产的工单仍按它确定由谁登记进度。
 */
function machineTypeChanges(
  target: MachineTypeTarget,
  isOutsource: boolean,
  selected: readonly MachineType[] | undefined,
) {
  if (!usesCraftMachineTypes(target)) return {};
  const current = craftMachineTypes(target);
  const next = selected ? CRAFT_MACHINE_TYPES.filter((type) => selected.includes(type)) : current;
  if (next.length === 0 && current.length > 0) {
    throw new CraftInvariantError('请至少保留一个生产机型，已投产的工单仍按它登记进度', 'machineTypes');
  }
  if (next.length === 0 && !isOutsource) {
    throw new CraftInvariantError('请选择生产机型，否则新工单没有可安排的师傅', 'machineTypes');
  }
  if (next.length === current.length && next.every((type) => current.includes(type))) return {};
  const keepDefault = target.defaultMachineType !== null && next.includes(target.defaultMachineType);
  return {
    defaultWorkerType: WorkerType.MACHINE,
    defaultMachineType: keepDefault ? target.defaultMachineType : next[0]!,
    inHouseMachineTypes: next,
  };
}

// Stable order for list views: active first, then by sortOrder, then by
// name as a tiebreaker. Foreman / sales pick from this list during order
// entry (future slice), so putting active-and-early crafts at the top
// matters.
export async function listCrafts(): Promise<CraftSummary[]> {
  return db.craft.findMany({
    select: SUMMARY_SELECT,
    orderBy: [{ isActive: 'desc' }, { sortOrder: 'asc' }, { name: 'asc' }],
  });
}

export async function listCraftsPage(opts: {
  page: number;
  pageSize: number;
}): Promise<PaginatedResult<CraftSummary>> {
  const total = await db.craft.count();
  const window = paginationWindow(total, opts.page, opts.pageSize);
  const rows = await db.craft.findMany({
    select: SUMMARY_SELECT,
    orderBy: [
      { isActive: 'desc' },
      { sortOrder: 'asc' },
      { name: 'asc' },
      { id: 'asc' },
    ],
    skip: window.skip,
    take: window.take,
  });
  return paginatedResult(rows, total, window);
}

export async function listActiveCraftOrderOptions(): Promise<
  CraftOrderOption[]
> {
  const rows = await db.craft.findMany({
    where: {
      isActive: true,
      code: { notIn: [...RETIRED_CRAFT_CODES] },
    },
    select: {
      id: true,
      name: true,
      code: true,
      isOutsource: true,
      sortOrder: true,
    },
    orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }, { id: 'asc' }],
  });
  return rows.map(({ sortOrder, ...craft }) => ({
    ...craft,
    isLowFrequency: sortOrder >= LOW_FREQUENCY_SORT_ORDER,
  }));
}

export async function getCraftSummary(id: string): Promise<CraftSummary | null> {
  return db.craft.findUnique({ where: { id }, select: SUMMARY_SELECT });
}

export type CreateCraftData = {
  name: string;
  code: string | null;
  isOutsource: boolean;
  machineTypes?: readonly MachineType[];
  sortOrder: number;
};

export async function createCraft(data: CreateCraftData): Promise<CraftSummary> {
  const code = await resolveBusinessCode('CRAFT', data.code);
  if (isRetiredCraft({ code })) {
    throw new CraftInvariantError('历史工艺已退役，不能新建或重新启用');
  }
  const machineTypes = machineTypeChanges(
    { code, defaultWorkerType: null, defaultMachineType: null, inHouseMachineTypes: [] },
    data.isOutsource,
    data.machineTypes,
  );
  return db.$transaction(async (tx) => {
    await acquirePriceRuleSnapshotWriteLock(tx);
    return tx.craft.create({
      data: {
        name: data.name,
        code,
        isOutsource: data.isOutsource,
        ...machineTypes,
        sortOrder: data.sortOrder,
        isActive: true,
      },
      select: SUMMARY_SELECT,
    });
  });
}

// Activation is owned by setCraftActive, not this update path — see
// lib/account.ts for the rationale.
export type UpdateCraftData = {
  name: string;
  isOutsource: boolean;
  /** 省略时沿用已有机型。 */
  machineTypes?: readonly MachineType[];
  sortOrder: number;
};

export async function updateCraft(
  id: string,
  data: UpdateCraftData,
): Promise<CraftSummary> {
  return db.$transaction(async (tx) => {
    await acquirePriceRuleSnapshotWriteLock(tx);
    const target = await tx.craft.findUnique({
      where: { id },
      select: SUMMARY_SELECT,
    });
    if (!target) throw new CraftInvariantError('目标工艺不存在');

    return tx.craft.update({
      where: { id },
      data: {
        name: data.name,
        isOutsource: data.isOutsource,
        ...machineTypeChanges(target, data.isOutsource, data.machineTypes),
        sortOrder: data.sortOrder,
      },
      select: SUMMARY_SELECT,
    });
  });
}

// Soft-delete only. Crafts are referenced by ProductionTask rows; a hard
// delete would break historical tasks / salary records that reference the
// craft by id. Operators flip isActive to hide from new-order pickers.
export async function setCraftActive(
  id: string,
  isActive: boolean,
): Promise<CraftSummary> {
  return db.$transaction(async (tx) => {
    await acquirePriceRuleSnapshotWriteLock(tx);
    const target = await tx.craft.findUnique({
      where: { id },
      select: SUMMARY_SELECT,
    });
    if (!target) throw new CraftInvariantError('目标工艺不存在');
    if (isActive && isRetiredCraft(target)) {
      throw new CraftInvariantError('历史工艺已退役，不能重新启用');
    }
    if (target.isActive === isActive) return target;
    if (
      isActive && !target.isOutsource && usesCraftMachineTypes(target) &&
      craftMachineTypes(target).length === 0
    ) {
      throw new CraftInvariantError('这个厂内工艺还没有生产机型，请先在基本信息中选择并保存，再启用');
    }

    return tx.craft.update({
      where: { id },
      data: { isActive },
      select: SUMMARY_SELECT,
    });
  });
}

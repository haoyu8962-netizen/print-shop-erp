import type { Prisma } from '@/generated/prisma/client';
import { hasPermission } from '@/lib/auth/permissions-dict';
import { isDatabaseBusyError, postgresErrorCode } from '@/lib/database-errors';

export const WAREHOUSE_CONFIGURATION_LOCK = 'print-shop-erp:warehouse-configuration';

export class WarehouseInvariantError extends Error {
  constructor(message: string) { super(message); this.name = 'WarehouseInvariantError'; }
}

/** First lock of every inventory transaction. Never upgrade a shared lock. */
export async function acquireWarehouseStockLock(tx: Pick<Prisma.TransactionClient, '$executeRaw'>) {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock_shared(hashtextextended(${WAREHOUSE_CONFIGURATION_LOCK}, 0))`;
}

/**
 * 锁定本次要变动库存的全部物料，按编号顺序取得。必须在写入收货明细、调拨单、
 * 盘点明细等引用物料的记录之前调用：外键检查会先持有物料的共享锁，之后再要求
 * 更新锁，两张单据就会互相等待。
 * FOR NO KEY UPDATE 让库存写入之间互斥，不阻挡只引用物料的用料清单和采购单。
 */
export async function lockStockMaterials(
  tx: Pick<Prisma.TransactionClient, '$executeRaw'>,
  materialIds: readonly string[],
) {
  await tx.$executeRaw`
    SELECT id FROM "Material"
     WHERE id = ANY(${[...new Set(materialIds)]}::text[])
     ORDER BY id
     FOR NO KEY UPDATE`;
}

/** Configuration writers enter exclusively before reading availability or stock. */
export async function acquireWarehouseConfigurationLock(tx: Pick<Prisma.TransactionClient, '$executeRaw'>) {
  // Leave time for rollback before the default interactive transaction budget.
  // A queued exclusive waiter must not hold up later stock writers indefinitely.
  await tx.$executeRaw`SET LOCAL lock_timeout = '3s'`;
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${WAREHOUSE_CONFIGURATION_LOCK}, 0))`;
}

export function rethrowWarehouseWriteError(error: unknown): never {
  if (isDatabaseBusyError(error) || postgresErrorCode(error) === '55P03') {
    throw new WarehouseInvariantError('仓库正在处理出入库，请稍后重试');
  }
  throw error;
}

export async function requireWarehouseActor(tx: Prisma.TransactionClient, actorId: string) {
  const actor = await tx.user.findUnique({ where: { id: actorId }, select: {
    id: true, role: true, username: true, displayName: true, isActive: true,
  } });
  if (!actor?.isActive || !hasPermission('warehouse:manage', actor.role)) {
    throw new WarehouseInvariantError('当前账号无权维护仓库，请重新登录有权限的账号');
  }
  return actor;
}

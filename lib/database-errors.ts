export const DATABASE_BUSY_MESSAGE = '系统繁忙，请稍后重试';

// pg-pool 借用连接超时只抛出普通 Error，没有错误码，Prisma 原样传出。
// 前者是连接全部占用时排队超时，后者是新建连接超时；两者都发生在语句执行之前。
const POOL_TIMEOUT_MESSAGES: readonly string[] = [
  'timeout exceeded when trying to connect',
  'Connection terminated due to connection timeout',
];

/** 数据库暂时取不到连接或事务等待超时，可以提示用户稍后重试。 */
export function isDatabaseBusyError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  if ('code' in error && (error.code === 'P2024' || error.code === 'P2028')) return true;
  return error instanceof Error && POOL_TIMEOUT_MESSAGES.includes(error.message);
}

function errorProperty(value: unknown, key: string): unknown {
  return typeof value === 'object' && value !== null && key in value
    ? (value as Record<string, unknown>)[key]
    : undefined;
}

/** Prisma 把 PostgreSQL 错误码放在不同位置：原始 SQL 在 meta.code，驱动适配器在 cause。 */
export function postgresErrorCode(error: unknown): string | null {
  const meta = errorProperty(error, 'meta');
  const cause = errorProperty(errorProperty(meta, 'driverAdapterError'), 'cause') ?? errorProperty(error, 'cause');
  for (const code of [errorProperty(cause, 'originalCode'), errorProperty(cause, 'code'), errorProperty(meta, 'code')]) {
    if (typeof code === 'string') return code;
  }
  return null;
}

const TRANSACTION_CONFLICT_CODES = new Set(['40P01', '40001', '55P03']);

/** 事务因互相等锁、并发更新或等锁超时被中止，已全部回滚，原样再提交即可。 */
export function isTransactionConflictError(error: unknown): boolean {
  return errorProperty(error, 'code') === 'P2034' ||
    TRANSACTION_CONFLICT_CODES.has(postgresErrorCode(error) ?? '');
}

/** PostgreSQL 取消查询时，Prisma 的驱动适配器在原始错误中保留 SQLSTATE。 */
export function isDatabaseQueryCancelled(error: unknown): boolean {
  if (typeof error !== 'object' || !error || !('code' in error) || error.code !== 'P2010') return false;
  const { meta } = error as { meta?: { code?: string; driverAdapterError?: { cause?: { originalCode?: string } } } };
  return meta?.code === '57014' || meta?.driverAdapterError?.cause?.originalCode === '57014';
}

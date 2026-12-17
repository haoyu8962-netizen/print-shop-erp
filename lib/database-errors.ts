export const DATABASE_BUSY_MESSAGE = '系统繁忙，请稍后重试';

export function isDatabaseBusyError(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error &&
    (error.code === 'P2024' || error.code === 'P2028');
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

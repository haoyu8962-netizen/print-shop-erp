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

/** PostgreSQL 取消查询时，Prisma 的驱动适配器在原始错误中保留 SQLSTATE。 */
export function isDatabaseQueryCancelled(error: unknown): boolean {
  if (typeof error !== 'object' || !error || !('code' in error) || error.code !== 'P2010') return false;
  const { meta } = error as { meta?: { code?: string; driverAdapterError?: { cause?: { originalCode?: string } } } };
  return meta?.code === '57014' || meta?.driverAdapterError?.cause?.originalCode === '57014';
}

import { Prisma } from '../../generated/prisma/client';
import { db } from '../db';

type RetentionClient = Pick<Prisma.TransactionClient, '$executeRaw'>;

/**
 * 终态导出只保留范围，用于别名为 order_export 的 OrderExport 更新语句。
 * 勾选导出以保存的选择记录为准，已被改成筛选结果的历史行也按此恢复。
 */
export const ORDER_EXPORT_SCOPE_RECEIPT = Prisma.sql`jsonb_build_object(
  'scope',
  CASE
    WHEN EXISTS (
      SELECT 1
        FROM "OrderExportSelection" AS selection
       WHERE selection."exportId" = order_export."id"
    ) THEN 'selected'
    WHEN order_export."filters"->>'scope' IN ('all', 'selected')
      THEN order_export."filters"->>'scope'
    ELSE 'filtered'
  END
)`;

/**
 * Removes request parameters once an export job reaches a non-retryable
 * terminal state. Only the coarse export scope remains; deterministic hashes
 * of low-entropy filters can still be enumerated and are not a safe receipt.
 */
export async function scrubOrderExportFiltersForBackgroundJob(
  backgroundJobId: string,
  client: RetentionClient = db,
): Promise<number> {
  return client.$executeRaw(Prisma.sql`
    UPDATE "OrderExport" AS order_export
       SET "filters" = ${ORDER_EXPORT_SCOPE_RECEIPT},
           "updatedAt" = NOW()
     WHERE order_export."backgroundJobId" = ${backgroundJobId}
       AND order_export."status" = 'FAILED'::"OrderExportStatus"
       AND jsonb_typeof(order_export."filters") = 'object'
       AND order_export."filters" IS DISTINCT FROM ${ORDER_EXPORT_SCOPE_RECEIPT}
  `);
}

/** Scrubs terminal rows created before lifecycle scrubbing was introduced. */
export async function scrubTerminalOrderExportFilters(
  client: RetentionClient = db,
): Promise<number> {
  return client.$executeRaw(Prisma.sql`
    UPDATE "OrderExport" AS order_export
       SET "filters" = ${ORDER_EXPORT_SCOPE_RECEIPT},
           "updatedAt" = NOW()
     WHERE order_export."status" IN (
       'READY'::"OrderExportStatus",
       'FAILED'::"OrderExportStatus",
       'EXPIRED'::"OrderExportStatus"
     )
       AND jsonb_typeof(order_export."filters") = 'object'
       AND order_export."filters" IS DISTINCT FROM ${ORDER_EXPORT_SCOPE_RECEIPT}
  `);
}

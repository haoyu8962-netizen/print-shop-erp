import { OrderExportStatus } from '@/generated/prisma/enums';

export const ORDER_EXPORT_POLLING_TIMEOUT_MS = 120_000;

type ExportState = { id: string; status: OrderExportStatus; fileName: string };

export function pendingOrderExportSignature(
  exports: readonly Pick<ExportState, 'id' | 'status'>[],
): string {
  return exports
    .filter((item) => item.status === OrderExportStatus.PENDING)
    .map((item) => item.id)
    .sort()
    .join('|');
}

/** 仍在等待结果的任务；暂时不在最近列表里的任务继续保留。 */
export function waitingOrderExports(
  waiting: ReadonlySet<string>,
  exports: readonly ExportState[],
): ReadonlySet<string> {
  const next = new Set(waiting);
  for (const item of exports) {
    if (item.status === OrderExportStatus.PENDING) next.add(item.id);
    else next.delete(item.id);
  }
  return next;
}

/** 读屏提示：等待中的任务结束后，逐份说明各自的结果；没有任务结束时为空。 */
export function finishedOrderExportsMessage(
  waiting: ReadonlySet<string>,
  exports: readonly ExportState[],
): string {
  return exports.filter((item) => waiting.has(item.id)).map(({ fileName, status }) => {
    switch (status) {
      case OrderExportStatus.PENDING:
        return '';
      case OrderExportStatus.READY:
        return `导出“${fileName}”已生成，可以下载。`;
      case OrderExportStatus.FAILED:
        return `导出“${fileName}”失败，请重新导出。`;
      case OrderExportStatus.EXPIRED:
        return `导出“${fileName}”已过期，请重新导出。`;
    }
  }).join('');
}

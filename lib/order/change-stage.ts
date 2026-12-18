import { OrderChangeRequestError } from './change-request-error';
import { OrderStatus, OrderWorkflowAction, type Prisma } from '@/generated/prisma/client';

/** 批准修改时在这些阶段升级纸质工单版本。 */
export const VERSIONED_CHANGE_STATUSES: ReadonlySet<OrderStatus> = new Set<OrderStatus>([
  OrderStatus.CONFIRMED,
  OrderStatus.RELEASED,
  OrderStatus.FOILING,
  OrderStatus.PACKING,
]);

/** 已下发的阶段：旧版纸质工单作废，并生成新版待打印请求。 */
export const REPRINT_CHANGE_STATUSES: ReadonlySet<OrderStatus> = new Set<OrderStatus>([
  OrderStatus.RELEASED,
  OrderStatus.FOILING,
  OrderStatus.PACKING,
]);

/** Pausing changes execution, not the proposed business facts or their version. */
export async function resolveOrderChangeStageInTx(
  tx: Prisma.TransactionClient,
  order: { id: string; status: OrderStatus },
): Promise<OrderStatus> {
  if (order.status !== OrderStatus.ON_HOLD) return order.status;
  const hold = await tx.orderWorkflowDecision.findFirst({
    where: { orderId: order.id, action: OrderWorkflowAction.HOLD },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    select: { fromStatus: true },
  });
  const allowedStages: readonly OrderStatus[] = [
    OrderStatus.CONFIRMED,
    OrderStatus.RELEASED,
    OrderStatus.FOILING,
    OrderStatus.PACKING,
  ];
  if (!hold || !allowedStages.includes(hold.fromStatus)) {
    throw new OrderChangeRequestError('暂停工单缺少可验证的原生产状态，请先核对暂停记录');
  }
  return hold.fromStatus;
}

/** 按批准时实际采用的阶段（暂停单取暂停前阶段）计算纸质工单版本与是否重印。 */
export async function previewOrderChangeWorkOrderImpactInTx(
  tx: Prisma.TransactionClient,
  order: { id: string; status: OrderStatus; workOrderVersion: number | null },
): Promise<{ workOrderVersionAfter: number; reprintsPaper: boolean }> {
  const stage = await resolveOrderChangeStageInTx(tx, order);
  const current = order.workOrderVersion ?? 1;
  return {
    workOrderVersionAfter: current + (VERSIONED_CHANGE_STATUSES.has(stage) ? 1 : 0),
    reprintsPaper: REPRINT_CHANGE_STATUSES.has(stage),
  };
}

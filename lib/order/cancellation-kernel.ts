import type { Prisma } from '../../generated/prisma/client';
import { BackgroundJobStatus, NotificationStatus, OrderStatus, ProductionOperationStatus } from '../../generated/prisma/enums';
import { NOTIFICATION_EVENTS, SUPERSEDED_BEFORE_SEND_ERROR } from '../notification/events';
import { salaryIdentityLockKey } from '../salary/hourly-lock';
import { transitionOrder } from './status-machine';

const UNFINISHED = [ProductionOperationStatus.PENDING, ProductionOperationStatus.IN_PROGRESS];

/** 修改批准后：完工时间没有变化时保留排队中的通知，重新生产时取消旧版本的通知。 */
export async function settleCompletionDeliveryAfterChangeInTx(
  tx: Prisma.TransactionClient,
  input: { orderId: string; previousCompletedAt: Date | null; now: Date },
): Promise<void> {
  const current = await tx.order.findUniqueOrThrow({ where: { id: input.orderId }, select: { completedAt: true, workOrderVersion: true } });
  if (input.previousCompletedAt && current.completedAt?.getTime() === input.previousCompletedAt.getTime()) return;
  await terminateCompletionDeliveryInTx(tx, {
    orderId: input.orderId,
    keepWorkOrderVersion: current.workOrderVersion,
    now: input.now,
    jobReason: 'SupersededWorkOrderVersion',
  });
}

async function terminateCompletionDeliveryInTx(
  tx: Prisma.TransactionClient,
  input: {
    orderId: string;
    keepWorkOrderVersion?: number;
    now: Date;
    jobReason: 'OrderCancelledBeforeCompletionNotification' | 'SupersededWorkOrderVersion';
  },
): Promise<void> {
  // 只改资料会沿用完工通知，排队中的通知可能属于更早的工单版本。
  const versionKeyPrefix = `notification:${NOTIFICATION_EVENTS.ORDER_COMPLETED}:${input.orderId}:v`;
  const deliveryKey = {
    startsWith: versionKeyPrefix,
    ...(input.keepWorkOrderVersion === undefined ? {} : { not: `${versionKeyPrefix}${input.keepWorkOrderVersion}` }),
  };
  await tx.backgroundJob.updateMany({
    where: {
      dedupeKey: deliveryKey,
      status: BackgroundJobStatus.PENDING,
    },
    data: {
      status: BackgroundJobStatus.CANCELLED,
      finishedAt: input.now,
      lockedBy: null,
      lockedAt: null,
      heartbeatAt: null,
      lastErrorCode: input.jobReason,
    },
  });
  // RETRYING proves the provider explicitly rejected the previous attempt,
  // so no delivery ambiguity exists. UNKNOWN/SENDING are left untouched
  // because they may represent a request whose acknowledgement was lost.
  await tx.notificationLog.updateMany({
    where: {
      deliveryKey,
      status: NotificationStatus.RETRYING,
    },
    data: {
      status: NotificationStatus.FAILED,
      errorMessage: SUPERSEDED_BEFORE_SEND_ERROR,
      sentAt: null,
      deliveryAttemptId: null,
      deliveryJobAttempt: null,
      deliveryStateVersion: { increment: 1 },
      lastAttemptAt: input.now,
    },
  });
}

/**
 * Closes an order as CANCELLED with a v2 settlement. The caller already holds the
 * settlement-cutoff (shared) and order-cascade locks and has run every precondition.
 * Production wages and reports are never touched: produced commission is kept.
 */
export async function closeOrderForCancellationInTx(tx: Prisma.TransactionClient, input: {
  order: { id: string; simpleProduction: boolean };
  fromStatus: OrderStatus;
  settleFee: string;
  now: Date;
}) {
  transitionOrder(input.fromStatus, OrderStatus.CANCELLED);
  let cancelledJobs = 0;
  if (input.order.simpleProduction) {
    const jobs = await tx.productionJob.findMany({ where: { orderId: input.order.id }, select: { workerId: true } });
    for (const workerId of [...new Set(jobs.map(job => job.workerId))].sort()) await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${salaryIdentityLockKey(workerId)}))`;
    cancelledJobs = (await tx.productionJob.updateMany({ where: { orderId: input.order.id, status: 'PENDING' }, data: { status: 'CANCELLED', revision: { increment: 1 } } }))?.count ?? 0;
  }
  const operations = await tx.productionOperation.updateMany({
    where: { orderId: input.order.id, status: { in: UNFINISHED } },
    data: { status: ProductionOperationStatus.CANCELLED },
  });
  const progressSteps = await tx.productionProgressStep.updateMany({
    where: { orderId: input.order.id, status: { in: UNFINISHED } },
    data: { status: ProductionOperationStatus.CANCELLED },
  });
  await tx.order.update({
    where: { id: input.order.id },
    data: {
      status: OrderStatus.CANCELLED,
      settledFee: input.settleFee,
      settledAt: input.now,
      settlementContractVersion: 2,
      revision: { increment: 1 },
    },
    select: { id: true },
  });
  await terminateCompletionDeliveryInTx(tx, {
    orderId: input.order.id,
    now: input.now,
    jobReason: 'OrderCancelledBeforeCompletionNotification',
  });
  return { cancelledJobs, cancelledOperations: operations?.count ?? 0, cancelledProgressSteps: progressSteps?.count ?? 0 };
}

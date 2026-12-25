import type { Prisma } from '@/generated/prisma/client';
import { db } from '@/lib/db';
import { orderCascadeLockKey } from '@/lib/order/locks';
import { inspectOrderProductionReadinessInTx, prepareOrderForProductionInTx } from '@/lib/order/production-readiness';
import { dispatchProductionCompletionNotification, maybeCompleteProductionOrder, type ProductionCompletionTx } from '@/lib/production-completion';
import { assertProductionAdmin, type ProductionActor } from './dispatch';
import { readProductionRouting } from './routing';
import { dispatchPreparedProduction } from './preparation-notification';

const legacyRework = {
  status: 'SCHEDULING', kind: 'REWORK', simpleProduction: false, requiresOutsource: false,
  completedAt: null, workOrderVersion: 1, billingMode: 'NO_CHARGE', settlementType: 'NO_CHARGE',
} as const;

export const legacyProductionEntryCandidates: Prisma.OrderWhereInput = {
  OR: [{ status: { in: ['PENDING_FACTORY', 'SUBMITTED', 'CONFIRMED'] } }, legacyRework],
};

const recipientSelect = { receiverName: true, receiverPhone: true, receiverAddress: true, expressCode: true } as const;

function hasCompleteAllocation(order: Awaited<ReturnType<typeof inspectOrderProductionReadinessInTx>>['order']) {
  const remaining = new Map(order.items.map(item => [item.id, item.quantity]));
  for (const shipment of order.shipments) {
    if (!shipment.lines.length) return false;
    for (const line of shipment.lines) {
      const available = remaining.get(line.orderItemId);
      if (available === undefined || line.quantity <= 0 || line.quantity > available) return false;
      if (line.quantity === available) remaining.delete(line.orderItemId);
      else remaining.set(line.orderItemId, available - line.quantity);
    }
  }
  return remaining.size === 0;
}

// 只处理首次投产时已明确记录零工序、零进度步骤的免费重做单。当前工艺和历史记录必须一致。
async function canCompleteLegacyRework(tx: Prisma.TransactionClient, orderId: string) {
  const candidate = await tx.order.findFirst({ where: {
    id: orderId, ...legacyRework, sourceOrder: { simpleProduction: false, kind: 'NORMAL' },
    outsourceScopeVersion: 1, outsourceCraftIds: { isEmpty: true },
    scheduledAt: { not: null }, shippedAt: null, settledAt: null, settledFee: null,
    pricingStatus: 'AUTO_CONFIRMED', confirmedFee: '0', totalAmount: '0', processingAmount: '0', packagingAmount: '0',
    priceRevision: 1, customerCharges: { none: {} }, changeRequests: { none: { status: 'PENDING' } },
    shipments: { some: { sequence: 1 }, every: { status: 'PLANNED', shippedAt: null } },
    items: { some: {}, every: { tasks: { none: {} }, subtotal: '0' } },
    packagingGroups: { some: {}, every: { mode: 'UNPACKED', actualBagCount: 0, subtotal: '0' } },
    productionOperations: { none: {} }, productionProgressSteps: { none: {} },
    productionJobs: { none: {} }, outsourceOrders: { none: {} },
    logs: { some: { action: 'OPERATIONS_MATERIALIZED', AND: [
      { changedFields: { path: ['status', 'after'], equals: 'SCHEDULING' } },
      { changedFields: { path: ['requiresOutsource', 'after'], equals: false } },
      { changedFields: { path: ['productionOperations', 'after'], equals: [] } },
      { changedFields: { path: ['productionProgressSteps', 'after'], equals: [] } },
    ] } },
  }, select: { ...recipientSelect, shipments: { select: { sequence: true, ...recipientSelect } } } });
  if (!candidate || candidate.shipments.some(shipment => !shipment.receiverAddress?.trim())) return false;
  const primary = candidate.shipments.find(shipment => shipment.sequence === 1);
  const fields = ['receiverName', 'receiverPhone', 'receiverAddress', 'expressCode'] as const;
  if (!primary || fields.some(field => (primary[field]?.trim() ?? '') !== (candidate[field]?.trim() ?? ''))) return false;
  return (await readProductionRouting(tx, [orderId])).get(orderId)?.kind === 'READY';
}

/** Deployment repair only: no page reads mutate orders and no admin release button is needed. */
export async function repairLegacyProductionEntry(orderId: string, actor: ProductionActor, apply = false) {
  const result = await db.$transaction(async tx => {
    await assertProductionAdmin(tx, actor);
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${orderCascadeLockKey(orderId)}))`;
    const { order, ready, issues } = await inspectOrderProductionReadinessInTx(tx, orderId);
    if (order.status === 'SCHEDULING') {
      const unchanged = { orderId, before: order.status, after: order.status, changed: false, issues };
      if (!hasCompleteAllocation(order) || !(await canCompleteLegacyRework(tx, orderId))) return unchanged;
      if (!apply) return { ...unchanged, eligible: true, kind: 'READY' };
      const completed = await maybeCompleteProductionOrder(tx as unknown as ProductionCompletionTx, orderId, actor.id, new Date());
      if (!completed.completed) return unchanged;
      if (completed.orderStatus !== 'COMPLETED') throw new Error('重做工单的完工状态异常');
      await tx.order.update({ where: { id: orderId }, data: { revision: { increment: 1 } } });
      return { ...unchanged, changed: true, after: completed.orderStatus, notification: completed.notification };
    }
    if (!['PENDING_FACTORY', 'SUBMITTED', 'CONFIRMED'].includes(order.status)) return { orderId, before: order.status, after: order.status, changed: false, issues: [] };
    const routing = (await readProductionRouting(tx, [orderId])).get(orderId);
    if (!ready || !routing || routing.kind === 'BLOCKED' || routing.kind === 'ASSIGN') {
      return { orderId, before: order.status, after: order.status, changed: false, issues };
    }
    if (!apply) return { orderId, before: order.status, after: order.status, changed: false, eligible: true, kind: routing.kind, issues: [] };
    const prepared = await prepareOrderForProductionInTx(tx, orderId, actor, new Date());
    return { orderId, before: order.status, after: prepared.status, changed: order.status !== prepared.status, issues: prepared.issues, notification: prepared.notification, scheduledNotification: prepared.scheduledNotification };
  });
  if ('notification' in result) await dispatchProductionCompletionNotification(result.notification);
  if ('scheduledNotification' in result) await dispatchPreparedProduction(result.scheduledNotification);
  return { orderId: result.orderId, before: result.before, after: result.after, changed: result.changed, issues: result.issues,
    ...('eligible' in result ? { eligible: result.eligible, kind: result.kind } : {}) };
}

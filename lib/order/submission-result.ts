import { db } from '../db';
import { OrderStatus, Role, type OrderQuotedFeeCompleteness } from '../../generated/prisma/enums';

export type OrderSubmissionResult =
  | { state: 'draft' }
  | { state: 'submitted'; readyForProduction: boolean; quotedFeeCompleteness: OrderQuotedFeeCompleteness | null }
  | { state: 'rejected' | 'cancelled' | 'missing' };

const AWAITING_FACTORY: readonly OrderStatus[] = [OrderStatus.PENDING_FACTORY, OrderStatus.SUBMITTED];

/** 提交回执中断后核对原工单，避免把已提交的工单再提交一次。 */
export async function readOrderSubmissionResult(
  orderId: string,
  actor: { id: string; role: Role },
): Promise<OrderSubmissionResult> {
  const order = await db.order.findFirst({
    where: { id: orderId, ...(actor.role === Role.ADMIN ? {} : { submitterId: actor.id }) },
    select: { status: true, quotedFeeCompleteness: true },
  });
  if (!order) return { state: 'missing' };
  if (order.status === OrderStatus.DRAFT) return { state: 'draft' };
  if (order.status === OrderStatus.REJECTED) return { state: 'rejected' };
  if (order.status === OrderStatus.CANCELLED) return { state: 'cancelled' };
  return {
    state: 'submitted',
    readyForProduction: !AWAITING_FACTORY.includes(order.status),
    quotedFeeCompleteness: order.quotedFeeCompleteness,
  };
}

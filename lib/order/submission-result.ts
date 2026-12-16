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

export type CreatedOrderMatch = { submissionId: string; orderId: string; orderNo: string };

/** 按建单编号找回本人已建的工单，供建单页恢复本机草稿时核对。 */
export async function findOrdersBySubmissionIds(
  submissionIds: string[],
  actor: { id: string },
): Promise<CreatedOrderMatch[]> {
  const rows = await db.order.findMany({
    where: { clientSubmissionId: { in: submissionIds }, createdById: actor.id },
    select: { id: true, orderNo: true, clientSubmissionId: true },
  });
  return rows.flatMap(({ id, orderNo, clientSubmissionId }) => (
    clientSubmissionId ? [{ submissionId: clientSubmissionId, orderId: id, orderNo }] : []
  ));
}

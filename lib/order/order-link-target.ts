import { Role } from '@/generated/prisma/enums';
import { getOrderScopeFilter } from '@/lib/auth/order-scope';
import { db } from '@/lib/db';

/** 按工单号找到当前账号可查看的工单编号；管理员看全部，外部销售只看自己提交的。 */
export async function findLinkedOrderId(
  actor: { id: string; role: Role },
  orderNo: string,
): Promise<string | null> {
  if (actor.role !== Role.ADMIN && actor.role !== Role.SALES) return null;
  const order = await db.order.findFirst({
    where: { AND: [getOrderScopeFilter(actor), { orderNo }] },
    select: { id: true },
  });
  return order?.id ?? null;
}

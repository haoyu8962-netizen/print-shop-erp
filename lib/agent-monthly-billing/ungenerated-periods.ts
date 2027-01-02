import type { Prisma } from '../../generated/prisma/client';
import { UNBILLED_ORDER_WHERE } from './eligibility';
import { agentBillPeriodOf, agentBillPeriodRange } from './period';

/** 账期之前有工单结算、但还没有生成账单的月份。 */
export async function readUngeneratedPeriods(
  tx: Pick<Prisma.TransactionClient, 'order' | 'agentMonthlyBill'>,
  agentIds: string[],
  period: string,
) {
  const [orders, bills] = await Promise.all([
    tx.order.findMany({
      where: { ...UNBILLED_ORDER_WHERE, submitterId: { in: agentIds }, settledAt: { lt: agentBillPeriodRange(period).start } },
      select: { submitterId: true, settledAt: true },
    }),
    tx.agentMonthlyBill.findMany({
      where: { agentUserId: { in: agentIds }, period: { lt: period } },
      select: { agentUserId: true, period: true },
    }),
  ]);
  const generated = new Set(bills.map((bill) => `${bill.agentUserId}:${bill.period}`));
  return orders
    .map((order) => ({ agentUserId: order.submitterId, period: agentBillPeriodOf(order.settledAt!) }))
    .filter((order) => !generated.has(`${order.agentUserId}:${order.period}`));
}

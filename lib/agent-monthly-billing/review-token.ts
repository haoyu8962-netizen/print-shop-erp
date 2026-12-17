import { createHash } from 'node:crypto';
import type Decimal from 'decimal.js';
import type { Prisma } from '../../generated/prisma/client';

/** 账单详情页供管理员核对的内容；确认时按同一范围重新读取。 */
const REVIEW_SELECT = {
  memberSubtotal: true,
  adjustmentAmount: true,
  totalAmount: true,
  items: {
    select: {
      orderId: true,
      orderNoSnapshot: true,
      workOrderVersionSnapshot: true,
      orderStatusSnapshot: true,
      settledFeeSnapshot: true,
      settledAtSnapshot: true,
      settlementDetailSnapshot: true,
    },
  },
  adjustments: { select: { creditId: true, amount: true } },
} satisfies Prisma.AgentMonthlyBillSelect;

type Money = Decimal.Value | { toString(): string };

type ReviewedBill = {
  memberSubtotal: Money;
  adjustmentAmount: Money;
  totalAmount: Money;
  items: ReadonlyArray<{
    orderId: string;
    orderNoSnapshot: string;
    workOrderVersionSnapshot: number;
    orderStatusSnapshot: string;
    settledFeeSnapshot: Money;
    settledAtSnapshot: Date;
    settlementDetailSnapshot?: unknown;
  }>;
  adjustments: ReadonlyArray<{ creditId: string; amount: Money }>;
};

/** 账单金额、工单明细和跨月调整的标识；任一项变化，标识随之变化，与读取顺序无关。 */
export function agentBillReviewToken(bill: ReviewedBill): string {
  const rows = [
    ...bill.items.map((item) => JSON.stringify([
      'item',
      item.orderId,
      item.orderNoSnapshot,
      item.workOrderVersionSnapshot,
      item.orderStatusSnapshot,
      String(item.settledFeeSnapshot),
      item.settledAtSnapshot.toISOString(),
      item.settlementDetailSnapshot ?? null,
    ])),
    ...bill.adjustments.map((row) => JSON.stringify(['adjustment', row.creditId, String(row.amount)])),
  ].sort();
  return createHash('sha256')
    .update(JSON.stringify([
      String(bill.memberSubtotal),
      String(bill.adjustmentAmount),
      String(bill.totalAmount),
      rows,
    ]))
    .digest('hex');
}

/** 按账单当前保存的内容计算标识；确认时须在账单锁内调用。 */
export async function readAgentBillReviewToken(
  client: Pick<Prisma.TransactionClient, 'agentMonthlyBill'>,
  billId: string,
): Promise<string> {
  return agentBillReviewToken(await client.agentMonthlyBill.findUniqueOrThrow({
    where: { id: billId },
    select: REVIEW_SELECT,
  }));
}

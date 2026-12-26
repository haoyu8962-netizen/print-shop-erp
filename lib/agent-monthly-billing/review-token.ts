import { createHash } from 'node:crypto';
import type Decimal from 'decimal.js';
import type { Prisma } from '../../generated/prisma/client';
import { MEMBER_BATCH_SIZE, readBillOrderIds } from './draft-members';

/** 账单详情页供管理员核对的内容；确认时按同一范围重新读取。 */
const REVIEW_SELECT = {
  memberSubtotal: true,
  adjustmentAmount: true,
  totalAmount: true,
  items: {
    take: MEMBER_BATCH_SIZE + 1,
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

function reviewAmounts(bill: ReviewedBill) {
  return [String(bill.memberSubtotal), String(bill.adjustmentAmount), String(bill.totalAmount)];
}

function reviewItems(items: ReviewedBill['items']) {
  return items.map((item) => JSON.stringify([
    'item',
    item.orderId,
    item.orderNoSnapshot,
    item.workOrderVersionSnapshot,
    item.orderStatusSnapshot,
    String(item.settledFeeSnapshot),
    item.settledAtSnapshot.toISOString(),
    item.settlementDetailSnapshot ?? null,
  ])).sort();
}

function reviewAdjustments(bill: ReviewedBill) {
  return bill.adjustments.map((row) => JSON.stringify(['adjustment', row.creditId, String(row.amount)])).sort();
}

/** 账单金额、工单明细和跨月调整的标识；任一项变化，标识随之变化，与读取顺序无关。 */
export function agentBillReviewToken(bill: ReviewedBill): string {
  const rows = [...reviewAdjustments(bill), ...reviewItems(bill.items)];
  return createHash('sha256').update(JSON.stringify([...reviewAmounts(bill), rows])).digest('hex');
}

/** 按账单当前保存的内容计算标识；确认时须在账单锁内调用。 */
export async function readAgentBillReviewToken(
  client: Prisma.TransactionClient,
  billId: string,
): Promise<string> {
  const bill = await client.agentMonthlyBill.findUniqueOrThrow({
    where: { id: billId },
    select: REVIEW_SELECT,
  });
  if (bill.items.length <= MEMBER_BATCH_SIZE) return agentBillReviewToken(bill);

  // 沿用整单 JSON 的排序规则。adjustment 在 item 前，工单按唯一的 orderId 编码排序。
  const ids = (await readBillOrderIds(client, billId))
    .map(id => ({ id, key: JSON.stringify(id) }))
    .sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
  const adjustments = reviewAdjustments(bill);
  const hash = createHash('sha256').update(JSON.stringify(reviewAmounts(bill)).slice(0, -1))
    .update(',[').update(JSON.stringify(adjustments).slice(1, -1));
  for (let start = 0; start < ids.length; start += MEMBER_BATCH_SIZE) {
    const keys = ids.slice(start, start + MEMBER_BATCH_SIZE).map(row => row.id);
    const batch = await client.agentMonthlyBillItem.findMany({
      where: { billId, orderId: { in: keys } }, select: REVIEW_SELECT.items.select,
    });
    if (batch.length !== keys.length) throw new Error('草稿明细数量已变化，请重新核对');
    if (start || adjustments.length) hash.update(',');
    hash.update(JSON.stringify(reviewItems(batch)).slice(1, -1));
  }
  return hash.update(']]').digest('hex');
}

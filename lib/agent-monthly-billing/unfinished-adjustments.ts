import Decimal from 'decimal.js';
import type { Prisma } from '../../generated/prisma/client';
import { AgentMonthlyBillStatus } from '../../generated/prisma/enums';
import { db } from '../db';
import { BILL_AMOUNT_MAX } from './limits';
import { readUngeneratedPeriods } from './ungenerated-periods';

type ReadClient = Pick<Prisma.TransactionClient, 'agentMonthlyBill' | 'agentMonthlyBillCredit' | 'order'>;

type UnfinishedAdjustment = {
  creditId: string;
  /** 正数为补收，负数为抵扣。 */
  requestedAmount: string;
  reason: string;
  createdAt: Date;
};

/**
 * 找出已保存、但本应计入现有草稿却尚未计入的抵扣或补收。
 * 没有后续草稿、草稿已无可抵扣金额、补收超出账单上限、补收留给尚未出账的较早月份，都属于正常等待，不在此列。
 * 每次生成、确认、更正都会重新分摊，因此结果非空只说明录入后的分摊中断或仍在进行。
 */
export async function findUnfinishedAdjustments(
  source: { itemId: string; agentUserId: string; period: string },
  client: ReadClient = db,
): Promise<UnfinishedAdjustment[]> {
  // 先读草稿再读分摊：两次读取之间完成的分摊不会被误判为中断。
  const drafts = await client.agentMonthlyBill.findMany({
    where: {
      agentUserId: source.agentUserId,
      status: AgentMonthlyBillStatus.DRAFT,
      period: { gt: source.period },
    },
    select: {
      period: true,
      memberSubtotal: true,
      totalAmount: true,
      _count: { select: { items: true } },
      adjustments: { where: { amount: { gt: 0 } }, select: { amount: true } },
    },
    orderBy: [{ period: 'asc' }, { id: 'asc' }],
  });
  const earliest = drafts[0];
  if (!earliest) return [];
  const earliestCharges = earliest.adjustments.reduce(
    (sum, row) => sum.plus(row.amount.toString()),
    new Decimal(earliest.memberSubtotal.toString()),
  );
  const creditable = drafts.some((draft) => new Decimal(draft.totalAmount.toString()).gt(0));

  // 与分摊规则一致：没有工单的草稿不计入应留给较早未出账月份的补收。
  const surchargeReserved = earliest._count.items === 0 &&
    (await readUngeneratedPeriods(client, [source.agentUserId], earliest.period)).some((row) => row.period > source.period);

  const credits = await client.agentMonthlyBillCredit.findMany({
    where: { sourceItemId: source.itemId },
    select: {
      id: true, requestedAmount: true, reason: true, createdAt: true,
      allocations: { select: { amount: true } },
    },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
  });
  return credits.filter((credit) => {
    const requested = new Decimal(credit.requestedAmount.toString());
    const remaining = credit.allocations.reduce(
      (left, row) => left.minus(new Decimal(row.amount.toString()).abs()),
      requested.abs(),
    );
    if (remaining.lte(0)) return false;
    return requested.isNegative()
      ? creditable
      : !surchargeReserved && earliestCharges.plus(remaining).lte(BILL_AMOUNT_MAX);
  }).map((credit) => ({
    creditId: credit.id,
    requestedAmount: new Decimal(credit.requestedAmount.toString()).toFixed(2),
    reason: credit.reason,
    createdAt: credit.createdAt,
  }));
}

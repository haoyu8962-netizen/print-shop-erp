import Decimal from 'decimal.js';
import type { Prisma } from '@/generated/prisma/client';

type Amount = Decimal.Value | { toString(): string };

/** 销售不能修改减免，只能联系管理员处理。 */
export const REDUCTION_NEEDS_ADMIN_MESSAGE = '已有减免会使工单合计低于加工费，请联系管理员调整减免后重新提交';

/**
 * 工单合计不得低于加工费（数据库约束 Order_receivable_amounts_valid），即减免不能超过其他收费之和。
 * reductionAmount 是全部负数收费之和。合计有效时返回 null，否则返回包含减免上限的提示。
 */
export function reductionLimitMessage(input: { processingAmount: Amount; totalAmount: Amount; reductionAmount: Amount }): string | null {
  const chargeTotal = new Decimal(input.totalAmount.toString()).minus(input.processingAmount.toString());
  if (!chargeTotal.isNegative()) return null;
  const limit = chargeTotal.minus(input.reductionAmount.toString());
  return `减免会使工单合计低于加工费，减免合计最多 ${limit.toFixed(2)} 元，请调整减免金额后重试`;
}

/** 负数收费之和；非减免收费不计入。 */
export function sumReductions(amounts: Iterable<Amount | null>): Decimal {
  let sum = new Decimal(0);
  for (const amount of amounts) {
    const value = new Decimal(amount?.toString() ?? 0);
    if (value.isNegative()) sum = sum.plus(value);
  }
  return sum;
}

/** 收费明细写入后核对合计，提示中的减免上限取自已写入的明细。 */
export async function reductionLimitMessageInTx(
  tx: Prisma.TransactionClient,
  input: { orderId: string; processingAmount: Amount; totalAmount: Amount },
): Promise<string | null> {
  if (new Decimal(input.totalAmount.toString()).gte(input.processingAmount.toString())) return null;
  const reductions = await tx.orderCustomerCharge.aggregate({ where: { orderId: input.orderId, amount: { lt: 0 } }, _sum: { amount: true } });
  return reductionLimitMessage({ ...input, reductionAmount: reductions._sum.amount ?? 0 });
}

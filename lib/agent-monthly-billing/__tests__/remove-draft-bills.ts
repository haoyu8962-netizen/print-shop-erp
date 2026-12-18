import { db } from '@/lib/db';

/**
 * 测试清理用：只删除该测试销售名下、已取得编号的草稿账单及其明细和分摊。
 * 准备阶段中断而没有取得编号时不删除任何数据；清理不完整时抛出错误，由测试报告。
 */
export async function removeDraftBills(agentUserId: string, billIds: ReadonlyArray<string | undefined>) {
  const ids = billIds.filter((id): id is string => Boolean(id));
  if (ids.length === 0) return;
  const bill = { id: { in: ids }, agentUserId, status: 'DRAFT' } as const;
  await db.$transaction(async (tx) => {
    await tx.agentMonthlyBillAdjustment.deleteMany({ where: { bill } });
    await tx.agentMonthlyBillItem.deleteMany({ where: { bill } });
    const { count } = await tx.agentMonthlyBill.deleteMany({ where: bill });
    if (count !== ids.length) throw new Error(`测试草稿账单清理不完整：应删除 ${ids.length} 张，实际 ${count} 张`);
  });
}

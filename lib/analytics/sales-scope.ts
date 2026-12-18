import 'server-only';
import { Prisma } from '@/generated/prisma/client';

/** 免费重做按原单销售归属；管理员创建人不参与销售筛选。 */
export function analyticsSalesWhere(sales: string): Prisma.OrderWhereInput {
  return { OR: [
    { settlementType: 'EXTERNAL_SALES', submitterId: sales },
    { settlementType: 'NO_CHARGE', sourceOrder: { submitterId: sales } },
  ] };
}

/** SQL 调用方统一使用工单别名 o。 */
export function analyticsSalesCondition(sales: string): Prisma.Sql {
  return sales ? Prisma.sql`AND (
    (o."settlementType" = 'EXTERNAL_SALES' AND o."submitterId" = ${sales}) OR
    (o."settlementType" = 'NO_CHARGE' AND EXISTS (
      SELECT 1 FROM "Order" source WHERE source.id = o."sourceOrderId" AND source."submitterId" = ${sales}
    ))
  )` : Prisma.empty;
}

/** 报表按提交、完工或结算日期统计工单；三个日期都没有的工单（草稿、未提交就取消）不会出现在任何报表中。 */
const reportableOrderCondition = Prisma.sql`num_nonnulls(o."submittedAt", o."completedAt", o."settledAt") > 0`;

/**
 * 可按销售筛选的账号：全部现任销售，以及已转岗但名下仍有报表能统计到的工单、免费重做原单或月账单的账号。
 * 账号使用别名 u，归属规则与上面的工单筛选一致。
 */
export const analyticsSalesAccountCondition = Prisma.sql`(
  u.role = 'SALES'
  OR EXISTS (
    SELECT 1 FROM "Order" o WHERE o."submitterId" = u.id
      AND o."settlementType" = 'EXTERNAL_SALES' AND ${reportableOrderCondition}
  )
  OR EXISTS (
    SELECT 1 FROM "Order" source JOIN "Order" o ON o."sourceOrderId" = source.id
    WHERE source."submitterId" = u.id AND o."settlementType" = 'NO_CHARGE' AND ${reportableOrderCondition}
  )
  OR EXISTS (SELECT 1 FROM "AgentMonthlyBill" b WHERE b."agentUserId" = u.id)
)`;

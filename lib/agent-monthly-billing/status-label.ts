import { AgentMonthlyBillStatus } from '../../generated/prisma/enums';

/** 管理员导出中的月账单状态名称；月账单导出与工单导出的账单关联表共用。 */
export function agentMonthlyBillStatusLabel(status: AgentMonthlyBillStatus): string {
  if (status === AgentMonthlyBillStatus.DRAFT) return '草稿';
  if (status === AgentMonthlyBillStatus.CONFIRMED) return '已确认·待收';
  return '已收';
}

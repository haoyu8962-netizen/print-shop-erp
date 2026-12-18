import type {
  AgentMonthlyBillStatus,
  Role,
} from '../../generated/prisma/enums';

export type AgentMonthlyBillActor = {
  id: string;
  role: Role;
};

export type AgentMonthlyBillGenerationRow = {
  billId: string;
  agentUserId: string;
  period: string;
  status: AgentMonthlyBillStatus;
  orderCount: number;
  memberSubtotal: string;
  adjustmentAmount: string;
  totalAmount: string;
  created: boolean;
};

export type AgentMonthlyBillGenerationResult = {
  period: string;
  /** 新建或按当前结算更新的草稿；created 区分新建与更新。 */
  generated: AgentMonthlyBillGenerationRow[];
  /** 已确认或已收款的账单：核对无遗漏工单后原样保留，不算作生成或更新。 */
  unchanged: AgentMonthlyBillGenerationRow[];
  errors: Array<{ agentUserId: string; message: string }>;
};

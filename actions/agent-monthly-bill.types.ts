import type { AgentMonthlyBillStatus } from '../generated/prisma/enums';

export type AgentMonthlyBillActionResult =
  | {
      status: 'success';
      message: string;
      billStatus?: AgentMonthlyBillStatus;
    }
  | { status: 'invalid'; fieldErrors: Record<string, string[]> }
  | {
      status: 'error';
      message: string;
      /** 抵扣或补收已经保存，只差计入后续账单；页面不得再保留可重复提交的输入。 */
      adjustmentSaved?: true;
    };

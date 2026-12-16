import type { AgentMonthlyBillStatus } from '../generated/prisma/enums';

/** 抵扣或补收未保存时原样带回的输入。 */
export type AgentMonthlyBillCreditEntry = {
  direction: 'CREDIT' | 'SURCHARGE';
  amount: string;
  reason: string;
};

export type AgentMonthlyBillActionResult =
  | {
      status: 'success';
      message: string;
      billStatus?: AgentMonthlyBillStatus;
    }
  | { status: 'invalid'; fieldErrors: Record<string, string[]>; entry?: AgentMonthlyBillCreditEntry }
  | {
      status: 'error';
      message: string;
      entry?: AgentMonthlyBillCreditEntry;
      /** 抵扣或补收已经保存，只差计入后续账单；页面不得再保留可重复提交的输入。 */
      adjustmentSaved?: true;
    };

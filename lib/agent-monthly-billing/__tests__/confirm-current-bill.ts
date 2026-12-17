import { randomUUID } from 'node:crypto';
import { db } from '@/lib/db';
import { confirmAgentMonthlyBill } from '../commands';
import { AgentMonthlyBillReviewRequiredError } from '../errors';
import { AGENT_BILL_REVIEW_SELECT, agentBillReviewToken } from '../review-token';
import type { AgentMonthlyBillActor } from '../types';

export async function readReviewToken(billId: string) {
  return agentBillReviewToken(await db.agentMonthlyBill.findUniqueOrThrow({
    where: { id: billId }, select: AGENT_BILL_REVIEW_SELECT,
  }));
}

/** 测试准备用：按当前内容确认；草稿尚未归集工单时，先更新草稿，再按新内容确认一次。 */
export async function confirmCurrentBill(billId: string, actor: AgentMonthlyBillActor) {
  const confirm = async () => confirmAgentMonthlyBill(billId, actor, randomUUID(), await readReviewToken(billId));
  try {
    return await confirm();
  } catch (error) {
    if (!(error instanceof AgentMonthlyBillReviewRequiredError)) throw error;
    return confirm();
  }
}

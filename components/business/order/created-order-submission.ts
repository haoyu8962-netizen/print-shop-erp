import { readOrderSubmissionResultAction, submitOrderAction } from '@/actions/order';
import type { SubmitOrderMutationResult } from '@/actions/order.types';
import { OrderQuotedFeeCompleteness } from '@/generated/prisma/enums';
import { runSubmitOrderAction } from './order-create-invocation';

type SubmittedOutcome = { status: 'submitted'; readyForProduction: boolean; manualQuote: boolean };
type BlockedOutcome = { status: 'blocked'; message: string };
type QuoteChangedOutcome = Extract<SubmitOrderMutationResult, { status: 'quote_changed' }>;

const submitted = (readyForProduction: boolean, completeness: OrderQuotedFeeCompleteness | null): SubmittedOutcome => ({
  status: 'submitted',
  readyForProduction,
  manualQuote: completeness === OrderQuotedFeeCompleteness.EXCLUDES_MANUAL_ITEMS,
});
const blocked = (message: string): BlockedOutcome => ({ status: 'blocked', message });

/** 核对已建工单当前是否已提交；重试前必须先核对，不能直接再次提交。 */
export async function readCreatedOrderSubmission(
  orderId: string,
): Promise<SubmittedOutcome | BlockedOutcome | { status: 'draft' }> {
  let result: Awaited<ReturnType<typeof readOrderSubmissionResultAction>>;
  try {
    result = await readOrderSubmissionResultAction(orderId);
  } catch {
    return blocked('暂时无法确认工单是否已提交。请检查网络后点「继续完成」重新核对，或打开工单查看。');
  }
  switch (result.state) {
    case 'draft': return { status: 'draft' };
    case 'submitted': return submitted(result.readyForProduction, result.quotedFeeCompleteness);
    case 'rejected': return blocked('工单已提交，但被退回。请打开工单修改后重新提交。');
    case 'cancelled': return blocked('工单已取消，没有提交。请打开工单查看，需要时重新建单。');
    case 'missing': return blocked('找不到已建的工单。请到工单列表核对后再建单。');
  }
}

/** 提交已建工单。没有拿到成功结果时核对原工单，已提交的按成功处理。 */
export async function submitCreatedOrder(
  orderId: string,
  quoteToken: string | null,
): Promise<SubmittedOutcome | BlockedOutcome | QuoteChangedOutcome> {
  const result = await runSubmitOrderAction(() => submitOrderAction(orderId, quoteToken));
  if (result.status === 'success') return submitted(result.readyForProduction === true, result.quotedFeeCompleteness);
  if (result.status === 'quote_changed') return result;
  if (result.status === 'invalid') {
    return blocked(`草稿已安全保存，但提交失败：${Object.values(result.fieldErrors).flat().join('；')}`);
  }
  const actual = await readCreatedOrderSubmission(orderId);
  return actual.status === 'draft' ? blocked(`草稿已安全保存，但提交失败：${result.message}`) : actual;
}

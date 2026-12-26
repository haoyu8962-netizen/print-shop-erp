'use server';

import { revalidatePath } from 'next/cache';
import { z } from 'zod';
import { requirePermission } from '@/lib/auth/permissions';
import { collectFieldErrorsDeep } from '@/lib/admin/action-helpers';
import {
  confirmAgentMonthlyBill,
  createAgentMonthlyBillCredit,
  markAgentMonthlyBillPaid,
  resumeAgentMonthlyBillCreditAllocation,
} from '@/lib/agent-monthly-billing/commands';
import {
  AgentMonthlyBillAllocationUnfinishedError,
  AgentMonthlyBillingError,
  AgentMonthlyBillReviewRequiredError,
  InvalidAgentMonthlyBillTransitionError,
} from '@/lib/agent-monthly-billing/errors';
import { billAdjustmentKind, type CreditAllocationSummary } from '@/lib/agent-monthly-billing/presentation';
import { formatMoney } from '@/lib/dashboard/format';
import { generateAgentMonthlyBillsForPeriod } from '@/lib/agent-monthly-billing/generation';
import { isAgentBillPeriod } from '@/lib/agent-monthly-billing/period';
import { isDatabaseBusyError, isDatabaseQueryCancelled } from '@/lib/database-errors';
import type { AgentMonthlyBillActionResult, AgentMonthlyBillCreditEntry } from './agent-monthly-bill.types';

const idempotencyKey = z.string().trim().min(1).max(128);
const generateSchema = z.object({
  period: z.string().refine(isAgentBillPeriod, '请输入有效账期'),
}).strict();
const confirmSchema = z.object({
  idempotencyKey,
  reviewToken: z.string().regex(/^[0-9a-f]{64}$/),
}).strict();
const paidSchema = z
  .object({
    idempotencyKey,
    paymentMethod: z.string().trim().max(100).optional(),
    referenceNo: z.string().trim().max(100).optional(),
  })
  .strict();
const creditSchema = z
  .object({
    idempotencyKey,
    sourceItemId: z.string().trim().min(1).max(128),
    // 业主 2026-10-01：除抵扣外可补收；旧页面不带该字段时按抵扣处理。
    direction: z.enum(['CREDIT', 'SURCHARGE']).default('CREDIT'),
    amount: z
      .string()
      .trim()
      .regex(/^\d+(?:\.\d{1,2})?$/, '金额必须是最多两位小数的正数'),
    reason: z.string().trim().min(1).max(500),
  })
  .strict();

const resumeCreditSchema = z
  .object({ creditId: z.string().trim().min(1).max(128) })
  .strict();

function formObject(formData: FormData): Record<string, FormDataEntryValue> {
  // React adds action references and state metadata on native submissions.
  // Preserve every business entry, including files, so strict schemas can
  // reject unknown keys and invalid types instead of silently dropping them.
  return Object.fromEntries(
    [...formData.entries()].filter(([key]) => !key.startsWith('$ACTION_')),
  );
}

function submittedCreditEntry(formData: FormData): AgentMonthlyBillCreditEntry {
  const text = (name: string) => {
    const value = formData.get(name);
    return typeof value === 'string' ? value : '';
  };
  return {
    direction: text('direction') === 'SURCHARGE' ? 'SURCHARGE' : 'CREDIT',
    amount: text('amount'),
    reason: text('reason'),
  };
}

function mappedError(error: unknown): Extract<AgentMonthlyBillActionResult, { status: 'error' }> | null {
  if (error instanceof AgentMonthlyBillingError) {
    return { status: 'error', message: error.message };
  }
  if (isDatabaseBusyError(error) || isDatabaseQueryCancelled(error)) {
    return { status: 'error', message: '系统繁忙，请刷新账单，核对后重试。' };
  }
  return null;
}

function invalid(error: z.ZodError): Extract<AgentMonthlyBillActionResult, { status: 'invalid' }> {
  const messages: Readonly<Record<string, string>> = {
    period: '账期无效，请选择有效月份',
    idempotencyKey: '表单已失效，请刷新页面后重试',
    reviewToken: '无法判断当前页面的账单内容是否最新，请刷新页面核对后再确认',
    paymentMethod: '收款方式无效，请填写 100 字以内的文字',
    referenceNo: '流水号无效，请填写 100 字以内的文字',
    sourceItemId: '账单明细无效，请刷新页面后重试',
    direction: '请选择抵扣或补收',
    amount: '金额无效，请填写最多两位小数的正数',
    reason: '原因无效，请填写 1 至 500 字',
    creditId: '抵扣或补收记录无效，请刷新页面后重试',
  };
  return {
    status: 'invalid',
    fieldErrors: collectFieldErrorsDeep(error.issues.map((issue) => ({
      path: issue.path,
      message: issue.code === 'unrecognized_keys'
        ? '提交内容包含页面不支持的字段，请刷新后重试'
        : messages[String(issue.path[0])] ?? '提交内容无效，请检查后重试',
    }))),
  };
}

function refreshBillPages(billId?: string): void {
  revalidatePath('/owner/agent-bills');
  revalidatePath('/owner/agent-bills/unbilled');
  revalidatePath('/sales/bills');
  revalidatePath('/owner/agent-bills/[id]', 'page');
  revalidatePath('/sales/bills/[id]', 'page');
  revalidatePath('/owner/agent-bills/[id]/credits/[itemId]/new', 'page');
  if (billId) revalidatePath(`/owner/agent-bills/${billId}`);
}

export async function generateAgentMonthlyBillsAction(
  _previous: AgentMonthlyBillActionResult | null,
  formData: FormData,
): Promise<AgentMonthlyBillActionResult> {
  const actor = await requirePermission('bill:manage');
  const parsed = generateSchema.safeParse(formObject(formData));
  if (!parsed.success) return invalid(parsed.error);
  try {
    const result = await generateAgentMonthlyBillsForPeriod(
      parsed.data.period,
      actor,
    );
    refreshBillPages();
    const created = result.generated.filter((bill) => bill.created).length;
    const counts = `${result.period} 账单：新建 ${created} 张，更新草稿 ${result.generated.length - created} 张` +
      (result.unchanged.length > 0 ? `，已确认的 ${result.unchanged.length} 张未改动` : '');
    if (result.errors.length > 0) {
      const details = result.errors.slice(0, 5).map(error => error.message).join('；');
      return { status: 'error', message: `${counts}；${result.errors.length} 处金额异常，所属销售当月账单未更新：${details}${result.errors.length > 5 ? '。请核对其余未出账工单。' : ''}` };
    }
    return { status: 'success', message: counts };
  } catch (error) {
    if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'P2029') {
      return { status: 'error', message: `${parsed.data.period} 的数据量超过处理上限，本次未更新账单，请联系管理员。` };
    }
    const mapped = mappedError(error);
    if (mapped) return mapped;
    throw error;
  }
}

export async function confirmAgentMonthlyBillAction(
  billId: string,
  _previous: AgentMonthlyBillActionResult | null,
  formData: FormData,
): Promise<AgentMonthlyBillActionResult> {
  const actor = await requirePermission('bill:manage');
  const parsed = confirmSchema.safeParse(formObject(formData));
  if (!parsed.success) return invalid(parsed.error);
  try {
    const result = await confirmAgentMonthlyBill(
      billId,
      actor,
      parsed.data.idempotencyKey,
      parsed.data.reviewToken,
    );
    refreshBillPages(billId);
    return {
      status: 'success',
      billStatus: result.status,
      message:
        result.status === 'PAID'
          ? '零元账单已确认并自动结清'
          : '账单已确认',
    };
  } catch (error) {
    // 草稿或确认状态有变化时，随提示一起换成新内容供核对。
    if (error instanceof AgentMonthlyBillReviewRequiredError || error instanceof InvalidAgentMonthlyBillTransitionError) {
      refreshBillPages(billId);
    }
    const mapped = mappedError(error);
    if (mapped) return mapped;
    throw error;
  }
}

export async function markAgentMonthlyBillPaidAction(
  billId: string,
  _previous: AgentMonthlyBillActionResult | null,
  formData: FormData,
): Promise<AgentMonthlyBillActionResult> {
  const actor = await requirePermission('bill:mark-paid');
  // Parse every business key with a strict schema. In particular, a client
  // that attempts to submit `amount` is rejected; the service reads only the
  // locked bill total.
  const parsed = paidSchema.safeParse(formObject(formData));
  if (!parsed.success) return invalid(parsed.error);
  try {
    const result = await markAgentMonthlyBillPaid(
      {
        billId,
        idempotencyKey: parsed.data.idempotencyKey,
        paymentMethod: parsed.data.paymentMethod,
        referenceNo: parsed.data.referenceNo,
      },
      actor,
    );
    refreshBillPages(billId);
    return {
      status: 'success',
      billStatus: result.status,
      message: `已收款 ¥ ${result.amount}`,
    };
  } catch (error) {
    const mapped = mappedError(error);
    if (mapped) return mapped;
    throw error;
  }
}

/** 按本笔全部计入记录（含已确认账单）说明已计入与剩余待计入的金额。 */
function allocationMessage(kind: '抵扣' | '补收', allocation: CreditAllocationSummary): string {
  const { confirmed, pending, remaining } = allocation;
  if (confirmed === '0.00' && pending === '0.00') return `${kind}已记录，待计入后续账单`;
  const amounts = [
    confirmed !== '0.00' && `已${kind} ${formatMoney(confirmed)}`,
    pending !== '0.00' && `草稿暂计 ${formatMoney(pending)}`,
    remaining !== '0.00' && `待${kind} ${formatMoney(remaining)}`,
  ].filter(Boolean);
  const notice = remaining === '0.00' ? '' : '余额将计入后续账单，无需再次录入。';
  return `${kind}已记录。${amounts.join('，')}。${notice}`;
}

function allocatedCreditReceipt(
  billId: string,
  kind: '抵扣' | '补收',
  result: { allocatedBillIds: string[]; allocation: CreditAllocationSummary },
): AgentMonthlyBillActionResult {
  refreshBillPages(billId);
  for (const allocatedBillId of result.allocatedBillIds) {
    revalidatePath(`/owner/agent-bills/${allocatedBillId}`);
  }
  return { status: 'success', message: allocationMessage(kind, result.allocation) };
}

function unfinishedAllocation(billId: string, error: unknown): AgentMonthlyBillActionResult | null {
  if (!(error instanceof AgentMonthlyBillAllocationUnfinishedError)) return null;
  const { cause } = error;
  console.error('[agent-bill:credit] allocation unfinished', {
    creditId: error.creditId,
    name: cause instanceof Error ? cause.name : typeof cause,
    message: cause instanceof Error ? cause.message : 'non-Error rejection',
    stack: cause instanceof Error ? cause.stack : undefined,
  });
  refreshBillPages(billId);
  return { status: 'error', message: error.message, adjustmentSaved: true };
}

export async function createAgentMonthlyBillCreditAction(
  billId: string,
  _previous: AgentMonthlyBillActionResult | null,
  formData: FormData,
): Promise<AgentMonthlyBillActionResult> {
  const actor = await requirePermission('bill:manage');
  const parsed = creditSchema.safeParse(formObject(formData));
  if (!parsed.success) return { ...invalid(parsed.error), entry: submittedCreditEntry(formData) };
  try {
    const result = await createAgentMonthlyBillCredit(
      { ...parsed.data, expectedBillId: billId },
      actor,
    );
    return allocatedCreditReceipt(
      billId,
      parsed.data.direction === 'SURCHARGE' ? '补收' : '抵扣',
      result,
    );
  } catch (error) {
    const unfinished = unfinishedAllocation(billId, error);
    if (unfinished) return unfinished;
    const mapped = mappedError(error);
    if (mapped) return { ...mapped, entry: submittedCreditEntry(formData) };
    throw error;
  }
}

/** 抵扣或补收已保存但计入后续账单中断时，只重试计入，不新增记录。 */
export async function resumeAgentMonthlyBillCreditAction(
  billId: string,
  _previous: AgentMonthlyBillActionResult | null,
  formData: FormData,
): Promise<AgentMonthlyBillActionResult> {
  const actor = await requirePermission('bill:manage');
  const parsed = resumeCreditSchema.safeParse(formObject(formData));
  if (!parsed.success) return invalid(parsed.error);
  try {
    const result = await resumeAgentMonthlyBillCreditAllocation(
      { creditId: parsed.data.creditId, expectedBillId: billId },
      actor,
    );
    return allocatedCreditReceipt(billId, billAdjustmentKind(result.requestedAmount), result);
  } catch (error) {
    const mapped = unfinishedAllocation(billId, error) ?? mappedError(error);
    if (mapped) return mapped;
    throw error;
  }
}

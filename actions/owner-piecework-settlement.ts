'use server';

import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import { appendReceipt, safeReturnTo } from '@/lib/admin/receipt';
import { requirePermission } from '@/lib/auth/permissions';
import { parseStrictYmd } from '@/lib/auth/schemas';
import {
  lockPieceworkSettlement,
  lockPieceworkSettlementsForDate,
  markPieceworkSettlementPaid,
  PieceworkSettlementBatchInterruptedError,
  PieceworkSettlementError,
  type PieceworkSettlementBatchResult,
} from '@/lib/salary/piecework-settlement';

export type PieceworkSettlementMutationResult =
  | { status: 'success'; message: string }
  | { status: 'invalid'; fieldErrors: Record<string, string[]> }
  | { status: 'error'; message: string };

/** 批量锁定逐人提交，部分师傅未锁定时同时返回已经生效的结果。 */
export type PieceworkSettlementBatchMutationResult =
  | PieceworkSettlementMutationResult
  | {
      status: 'partial';
      locked: string[];
      alreadyLocked: string[];
      failures: string[];
      /** 中途系统出错、其余师傅未处理时的说明。 */
      interruption?: string;
    };

/** 锁定后当日考勤不能再修改，考勤页与工资页一起更新。 */
function revalidateLockedDay() {
  revalidatePath('/owner/salary');
  revalidatePath('/owner/salary/piecework');
  revalidatePath('/worker/salary');
  revalidatePath('/foreman/attendance');
}

/** 本次没有锁定任何人时只给出原因，否则同时列出已经生效的师傅。 */
function incompleteBatch(
  result: PieceworkSettlementBatchResult,
  interruption?: string,
): PieceworkSettlementBatchMutationResult {
  const failures = result.errors.map((entry) => `${entry.reporterName}：${entry.message}`);
  if (result.settled.length + result.alreadyLocked.length === 0) {
    return { status: 'error', message: [...failures, ...(interruption ? [interruption] : [])].join('；') };
  }
  return {
    status: 'partial',
    locked: result.settled.map((row) => row.reporterName),
    alreadyLocked: result.alreadyLocked.map((row) => row.reporterName),
    failures,
    ...(interruption ? { interruption } : {}),
  };
}

function safeOwnerReturnTo(value: FormDataEntryValue | null): string {
  return safeReturnTo(value, '/owner/salary/piecework');
}

export async function lockPieceworkSettlementAction(
  reporterId: string,
  workDate: string,
  _previous: PieceworkSettlementMutationResult | null,
  formData: FormData,
): Promise<PieceworkSettlementMutationResult> {
  const actor = await requirePermission('salary:rule:manage');
  if (!reporterId.trim() || !parseStrictYmd(workDate)) {
    return {
      status: 'invalid',
      fieldErrors: { _: ['报工人或结算日期无效'] },
    };
  }
  const basis = formData.get('previewBasis');
  const payableAmount = formData.get('previewAmount');
  if (typeof basis !== 'string' || !basis || typeof payableAmount !== 'string' || !payableAmount) {
    return {
      status: 'invalid',
      fieldErrors: { _: ['缺少确认时的工资金额，请刷新页面后重新核对'] },
    };
  }
  try {
    const receipt = await lockPieceworkSettlement({
      reporterId,
      workDate,
      actor,
      preview: { basis, payableAmount },
    });
    revalidateLockedDay();
    redirect(
      appendReceipt(safeOwnerReturnTo(formData.get('returnTo')), {
        locked: receipt.reporterName,
      }),
    );
  } catch (error) {
    if (error instanceof PieceworkSettlementError) {
      // 重新读取列表，让管理员看到变化后的金额再确认。
      if (error.code === 'PREVIEW_CHANGED') revalidatePath('/owner/salary/piecework');
      return { status: 'error', message: error.message };
    }
    throw error;
  }
}

export async function lockPieceworkSettlementDayAction(
  _previous: PieceworkSettlementBatchMutationResult | null,
  formData: FormData,
): Promise<PieceworkSettlementBatchMutationResult> {
  const actor = await requirePermission('salary:rule:manage');
  const workDate = formData.get('workDate');
  if (typeof workDate !== 'string' || !parseStrictYmd(workDate)) {
    return {
      status: 'invalid',
      fieldErrors: { workDate: ['请选择合法的结算日期'] },
    };
  }
  try {
    const result = await lockPieceworkSettlementsForDate({
      workDate,
      actor,
    });
    revalidateLockedDay();
    if (result.errors.length > 0) return incompleteBatch(result);
    redirect(
      appendReceipt(safeOwnerReturnTo(formData.get('returnTo')), {
        lockedCount: String(result.settled.length),
      }),
    );
  } catch (error) {
    if (error instanceof PieceworkSettlementBatchInterruptedError) {
      const { settled, errors, interrupted, notAttemptedCount } = error.partialResult;
      // 页面需要留下来显示已锁定的师傅，异常不再继续抛出，原因写入服务器日志。
      console.error('[piecework-settlement:lock-day] unexpected failure after partial progress', {
        committedCount: settled.length,
        businessErrorCount: errors.length,
        notAttemptedCount,
        name: error.cause instanceof Error ? error.cause.name : typeof error.cause,
        stack: error.cause instanceof Error ? error.cause.stack : undefined,
      });
      revalidateLockedDay();
      return incompleteBatch(
        error.partialResult,
        `处理${interrupted.reporterName}时系统出错${notAttemptedCount > 0 ? `，其后 ${notAttemptedCount} 人尚未处理` : ''}。请核对下方列表后再次锁定`,
      );
    }
    if (error instanceof PieceworkSettlementError) {
      return { status: 'error', message: error.message };
    }
    throw error;
  }
}

export async function markPieceworkSettlementPaidAction(
  settlementId: string,
  _previous: PieceworkSettlementMutationResult | null,
  formData: FormData,
): Promise<PieceworkSettlementMutationResult> {
  const actor = await requirePermission('salary:view:all');
  try {
    const receipt = await markPieceworkSettlementPaid({
      settlementId,
      actor,
    });
    revalidatePath('/owner/salary');
    revalidatePath('/owner/salary/piecework');
    revalidatePath(`/owner/salary/piecework/${settlementId}`);
    revalidatePath('/worker/salary');
    revalidatePath(`/worker/salary/${settlementId}`);
    redirect(
      appendReceipt(safeOwnerReturnTo(formData.get('returnTo')), {
        paid: receipt.reporterName,
      }),
    );
  } catch (error) {
    if (error instanceof PieceworkSettlementError) {
      return { status: 'error', message: error.message };
    }
    throw error;
  }
}

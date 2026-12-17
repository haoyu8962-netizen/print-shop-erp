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
  PieceworkSettlementError,
} from '@/lib/salary/piecework-settlement';

export type PieceworkSettlementMutationResult =
  | { status: 'success'; message: string }
  | { status: 'invalid'; fieldErrors: Record<string, string[]> }
  | { status: 'error'; message: string };

/** 批量锁定逐人提交，部分师傅未锁定时同时返回已经生效的结果。 */
export type PieceworkSettlementBatchMutationResult =
  | PieceworkSettlementMutationResult
  | { status: 'partial'; locked: string[]; alreadyLocked: string[]; failures: string[] };

/** 锁定后当日考勤不能再修改，考勤页与工资页一起更新。 */
function revalidateLockedDay() {
  revalidatePath('/owner/salary');
  revalidatePath('/owner/salary/piecework');
  revalidatePath('/worker/salary');
  revalidatePath('/foreman/attendance');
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
    const locked = result.settled.filter((row) => !row.idempotentReplay);
    if (result.errors.length > 0) {
      const failures = result.errors.map(
        (entry) => `${entry.reporterName}：${entry.message}`,
      );
      if (result.settled.length === 0) {
        return { status: 'error', message: failures.join('；') };
      }
      return {
        status: 'partial',
        locked: locked.map((row) => row.reporterName),
        alreadyLocked: result.settled
          .filter((row) => row.idempotentReplay)
          .map((row) => row.reporterName),
        failures,
      };
    }
    redirect(
      appendReceipt(safeOwnerReturnTo(formData.get('returnTo')), {
        lockedCount: String(locked.length),
      }),
    );
  } catch (error) {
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

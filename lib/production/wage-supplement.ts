import 'server-only';
import { z } from 'zod';
import { db } from '@/lib/db';
import { databaseClockNow } from '@/lib/background-jobs/clock';
import { orderCascadeLockKey } from '@/lib/order/locks';
import { salaryIdentityLockKey } from '@/lib/salary/hourly-lock';
import { pieceworkReportingDayGateLockKey, pieceworkSettlementLockKey } from '@/lib/salary/piecework-lock';
import { assertProductionAdmin, type ProductionActor } from './dispatch';
import { ProductionInputError } from './input-error';

export const closeSupplementSchema = z.object({ supplementId: z.string().min(1), revision: z.number().int().nonnegative(),
  reason: z.string().trim().min(1).max(500) }).strict();

/** 业主 2026-12-04 规则 4：管理员线下补付后据证关闭待补发；只允许 DUE → DISMISSED 一次。 */
export async function closeProductionWageSupplement(raw: z.infer<typeof closeSupplementSchema>, actor: ProductionActor) {
  const input = closeSupplementSchema.parse(raw);
  return db.$transaction(async tx => {
    await assertProductionAdmin(tx, actor);
    const row = await tx.productionWageSupplement.findUnique({ where: { id: input.supplementId }, include: { job: { select: { orderId: true } } } });
    if (!row) throw new ProductionInputError('待补发记录不存在，请刷新查看');
    const day = row.workDate.toISOString().slice(0, 10);
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${orderCascadeLockKey(row.job.orderId)}))`;
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${salaryIdentityLockKey(row.workerId)}))`;
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${pieceworkReportingDayGateLockKey(day)}))`;
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${pieceworkSettlementLockKey(row.workerId, day)}))`;
    const now = await databaseClockNow(tx);
    const closed = await tx.productionWageSupplement.updateMany({ where: { id: row.id, status: 'DUE', revision: input.revision },
      data: { status: 'DISMISSED', revision: { increment: 1 }, resolvedById: actor.id, resolvedAt: now, resolutionReason: input.reason } });
    if (closed.count !== 1) throw new ProductionInputError('待补发记录已变化，请刷新后核对');
    await tx.orderLog.create({ data: { orderId: row.job.orderId, operatorId: actor.id, action: 'PRODUCTION_WAGE_SUPPLEMENT_CLOSED', remark: input.reason,
      changedFields: { supplementId: row.id, jobId: row.jobId, workerId: row.workerId, workDate: day, commissionAmount: row.commissionAmount.toFixed(2), expectedAmount: row.expectedAmount?.toFixed(2) ?? null } } });
    return row.job.orderId;
  });
}

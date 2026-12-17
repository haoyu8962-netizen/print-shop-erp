import { ProductionInputError } from '@/lib/production/input-error';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { Prisma } from '@/generated/prisma/client';
import { db } from '@/lib/db';
import { orderCascadeLockKey } from '@/lib/order/locks';
import { salaryIdentityLockKey } from '@/lib/salary/hourly-lock';
import { assertProductionAdmin, type ProductionActor } from './dispatch';
import { lockProductionWageDay } from './completion-registration';
import { reopenAssignedProductionInTx } from './order-state';
import { assertNoHistoricalProductionReview } from './fact-guards';
import { listIncludedHistory } from './conflict-resolution';

export const correctionSchema = z.object({ jobId: z.string().min(1), revision: z.number().int().nonnegative(), requestKey: z.string().min(8).max(100), reason: z.string().trim().min(1).max(500), notActuallyProduced: z.literal(true) }).strict();
export async function correctProductionRegistration(raw: z.infer<typeof correctionSchema>, actor: ProductionActor) {
  const input = correctionSchema.parse(raw);
  const requestHash = createHash('sha256').update(JSON.stringify(input)).digest('hex');
  return db.$transaction(async tx => {
    await assertProductionAdmin(tx, actor);
    const locator = await tx.productionJob.findUnique({ where: { id: input.jobId }, select: { orderId: true } });
    if (!locator) throw new ProductionInputError('生产记录不存在，请刷新查看');
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${orderCascadeLockKey(locator.orderId)}))`;
    const replay = await tx.productionDispatchBatch.findUnique({ where: { id: `correction:${input.requestKey}` } });
    if (replay) {
      if (replay.requestHash !== requestHash || replay.actorId !== actor.id) throw new ProductionInputError('提交内容已变化，请重新核对');
      return locator.orderId;
    }
    const job = await tx.productionJob.findUniqueOrThrow({ where: { id: input.jobId }, include: { order: { include: { shipments: true } }, wages: true } });
    if (job.status !== 'COMPLETED' || job.revision !== input.revision || job.workOrderVersion !== job.order.workOrderVersion) throw new ProductionInputError('记录已变化或已有后续生产，请刷新核对');
    if (!['RELEASED', 'FOILING', 'PACKING'].includes(job.order.status) || job.order.shipments.some(row => row.status === 'SHIPPED')) throw new ProductionInputError('工单已关闭、暂停或发货，不能更正生产登记');
    if (await tx.orderChangeRequest.count({ where: { orderId: job.orderId, status: 'PENDING' } })) throw new ProductionInputError('存在待审批修改，请先处理');
    await assertNoHistoricalProductionReview(tx, job.orderId);
    // 业主 2026-12-04 规则 4：已有已结算日待补发的登记不能撤回（数据库触发器另有兜底）。
    if (await tx.productionWageSupplement.count({ where: { jobId: job.id } })) throw new ProductionInputError('已有已结算日待补发提成，不能撤销登记');
    const orderJobs = await tx.productionJob.findMany({ where: { orderId: job.orderId }, select: { workOrderVersion: true, factReview: { select: { status: true, evidence: true } } } });
    const included = listIncludedHistory(job.id, orderJobs);
    if (included.length) throw new ProductionInputError(`本次登记已包含${included.map(row => `工单 v${row.version} 核实的旧产量 ${row.quantity} 个`).join('、')}，不能按没有实际生产更正；请保留登记，提成有误时重新核定金额`);
    if (!job.workDate) throw new ProductionInputError('原生产日期缺失，请核对历史记录');
    // 只冲回本次登记当天的提成；更早日期的登记已各自更正，可能已经结算。
    const wages = job.wages.filter(wage => wage.workDate.getTime() === job.workDate!.getTime()).sort((a, b) => a.workerId.localeCompare(b.workerId));
    for (const workerId of [...new Set([job.workerId, ...wages.map(wage => wage.workerId)])].sort()) await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${salaryIdentityLockKey(workerId)}))`;
    await lockProductionWageDay(tx, job.workerId, job.workDate.toISOString().slice(0, 10));
    for (const wage of wages) await lockProductionWageDay(tx, wage.workerId, wage.workDate.toISOString().slice(0, 10));
    const changedFields = { jobId: job.id, correctionRevision: job.revision + 1, requestKey: input.requestKey,
      before: { status: job.status, workerId: job.workerId, workerName: job.workerName, completedQty: job.completedQty?.toString() ?? null,
        workDate: job.workDate?.toISOString() ?? null, completedAt: job.completedAt?.toISOString() ?? null, recordedById: job.recordedById, recordSource: job.recordSource,
        wages: wages.map(wage => ({ id: wage.id, workerId: wage.workerId, amount: wage.amount?.toString() ?? null })) },
      reason: input.reason, notActuallyProduced: true };
    await tx.orderLog.create({ data: { orderId: job.orderId, operatorId: actor.id, action: 'PRODUCTION_ERROR_CORRECTED', remark: input.reason, changedFields } });
    for (const wage of wages) {
      await tx.productionWage.update({ where: { id: wage.id }, data: { amount: '0', revision: { increment: 1 }, snapshot: { correction: changedFields, workDate: wage.workDate.toISOString().slice(0, 10) } } });
      await tx.productionWageEntry.create({ data: { wageId: wage.id, amount: wage.amount?.negated().toString() ?? '0', actorId: actor.id, reason: input.reason, requestKey: `${input.requestKey}:${wage.id}`, snapshot: changedFields } });
    }
    await tx.productionJob.update({ where: { id: job.id }, data: { status: 'PENDING', revision: { increment: 1 }, completedQty: null, completedAt: null, workDate: null, recordedById: null, recordSource: null, requestedQty: null, requestReason: null, requestedAt: null,
      snapshot: { ...(job.snapshot as Prisma.JsonObject), registrationPricing: null, registrationRequestHash: null, actualItemQuantities: null, fulfilledQuantities: null } } });
    if (job.operationId) await tx.productionOperation.update({ where: { id: job.operationId }, data: { status: 'PENDING' } });
    if (job.progressStepId) await tx.productionProgressStep.update({ where: { id: job.progressStepId }, data: { status: 'PENDING' } });
    await reopenAssignedProductionInTx(tx, job.orderId, actor.id);
    await tx.productionDispatchBatch.create({ data: { id: `correction:${input.requestKey}`, requestHash, actorId: actor.id, result: { orderId: job.orderId } } });
    return job.orderId;
  });
}

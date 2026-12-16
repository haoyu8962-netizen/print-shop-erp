import { ProductionInputError } from '@/lib/production/input-error';
import { createHash } from 'node:crypto';
import Decimal from 'decimal.js';
import { z } from 'zod';
import type { Prisma } from '@/generated/prisma/client';
import { db } from '@/lib/db';
import { orderCascadeLockKey } from '@/lib/order/locks';
import { assertProductionAdmin, type ProductionActor } from '@/lib/production/dispatch';
import { lockProductionFactDay } from '@/lib/production/completion-registration';
import { salaryIdentityLockKey } from './hourly-lock';
import { employmentCoversDate } from './employment';
import { isCorrectedWage } from './daily-minimum';
import { lateDailyMinimumEvidence } from './late-daily-minimum';
import { correctedCollaboratorIds, settledAllocationBaseline, settledAllocationIncrease } from './settled-day-allocation';

export const productionWageSchema = z.object({
  jobId: z.string().min(1), requestKey: z.string().min(8).max(100), reason: z.string().trim().min(1).max(500),
  allocations: z.array(z.object({ workerId: z.string().min(1), amount: z.string().regex(/^\d{1,10}(\.\d{1,2})?$/), expectedRevision: z.number().int().min(-1),
    // 业主 2026-12-04 规则 4：该参与人该日已结算时，页面核对时看到的已计基线。
    expectedSettledAmount: z.string().regex(/^\d{1,10}(\.\d{1,2})?$/).nullable().optional(),
    // 登记已更正为未实际生产的人员，须由管理员明确确认重新参加才恢复发薪依据。
    rejoined: z.literal(true).optional() }).strict()).min(1).max(20),
}).strict();
type ProductionWageInput = z.infer<typeof productionWageSchema>;
/** Final amounts, never extra whole amounts on top of an automatic wage. */
export async function allocateProductionWages(raw: ProductionWageInput, actor: ProductionActor) {
  const input = productionWageSchema.parse(raw);
  const allocations = [...input.allocations].sort((a, b) => a.workerId.localeCompare(b.workerId));
  if (new Set(allocations.map(row => row.workerId)).size !== allocations.length) throw new ProductionInputError('参与师傅重复，请核对提成分配');
  const requestHash = createHash('sha256').update(JSON.stringify({ ...input, allocations })).digest('hex');
  return db.$transaction(async tx => {
    await assertProductionAdmin(tx, actor);
    const locator = await tx.productionJob.findUnique({ where: { id: input.jobId }, select: { orderId: true } });
    if (!locator) throw new ProductionInputError('生产记录不存在，请刷新查看');
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${orderCascadeLockKey(locator.orderId)}))`;
    const replay = await tx.productionDispatchBatch.findUnique({ where: { id: `wage:${input.requestKey}` } });
    if (replay) {
      if (replay.requestHash !== requestHash || replay.actorId !== actor.id) throw new ProductionInputError('提交内容已变化，请刷新后核对提成');
      return locator.orderId;
    }
    const job = await tx.productionJob.findUniqueOrThrow({ where: { id: input.jobId }, include: { wages: true, factReview: true, wageSupplements: true } });
    if (job.status !== 'COMPLETED' || !job.workDate || !job.completedQty) throw new ProductionInputError('尚未登记实际生产完成，请先核对生产记录');
    if (job.factReview && ['OPEN', 'CONFLICT'].includes(job.factReview.status)) throw new ProductionInputError('历史生产待核对，请先核对后再登记提成');
    const currentWages = job.wages.filter(wage => wage.workDate.getTime() === job.workDate!.getTime());
    const currentSupplements = job.wageSupplements.filter(row => row.workDate.getTime() === job.workDate!.getTime());
    const corrected = new Set(correctedCollaboratorIds(job));
    const participants = new Set([...currentWages.map(wage => wage.workerId).filter(id => !corrected.has(id)), ...currentSupplements.map(row => row.workerId)]);
    if (!allocations.some(row => row.workerId === job.workerId) || [...participants].some(workerId => !allocations.some(row => row.workerId === workerId))) throw new ProductionInputError('请核对生产师傅及全部已登记参与人的最终提成');
    // Same sorted identity -> day -> worker/day order as account/report/settlement writers.
    for (const row of allocations) await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${salaryIdentityLockKey(row.workerId)}))`;
    const workDate = job.workDate.toISOString().slice(0, 10);
    const settlements = new Map<string, Awaited<ReturnType<typeof lockProductionFactDay>>['settlement']>();
    for (const row of allocations) settlements.set(row.workerId, (await lockProductionFactDay(tx, row.workerId, workDate)).settlement);
    const stale = () => new ProductionInputError('提成已调整或结算，请刷新后核对');
    const supplementIds: string[] = [];
    for (const row of allocations) {
      const existing = currentWages.find(wage => wage.workerId === row.workerId);
      const settlement = settlements.get(row.workerId) ?? null;
      if ((existing?.revision ?? -1) !== row.expectedRevision) throw stale();
      const worker = await tx.user.findUnique({ where: { id: row.workerId } });
      // 生产师傅和已登记的参与人在登记时核对过身份；之后调岗或修改任职日期，不影响核定这笔提成。
      const recorded = row.workerId === job.workerId || !!existing || currentSupplements.some(item => item.workerId === row.workerId);
      if (!worker || (!recorded && (worker.role !== 'WORKER' || !employmentCoversDate(job.workDate, worker)))) throw new ProductionInputError('参与人或生产日期无效，请核对实际参与师傅');
      const amount = new Decimal(row.amount).toFixed(2);
      if (row.rejoined && !corrected.has(row.workerId)) throw stale();
      const absent = corrected.has(row.workerId) && !row.rejoined;
      if (absent && !new Decimal(amount).isZero()) throw new ProductionInputError(`${worker.displayName} 已核实未参加本次生产；如确已重新参加，请先勾选确认重新参加，再登记提成`);
      if (settlement) {
        // 业主 2026-12-04 规则 4：该日已结算（生产师傅本人与协作者），原结算与工资行不动，增加部分另记待补发。
        const prior = currentSupplements.filter(item => item.workerId === row.workerId).map(item => item.commissionAmount.toString());
        const baseline = settledAllocationBaseline({ wage: existing ?? null, ownerReview: row.workerId === job.workerId ? job.factReview : null, priorSupplements: prior });
        if (baseline === null) throw new ProductionInputError('原补登记提成待核定，暂不能在该日登记提成');
        if (row.expectedSettledAmount == null || !new Decimal(row.expectedSettledAmount).eq(baseline)) throw stale();
        const increase = settledAllocationIncrease(baseline, amount);
        if (increase === null && row.rejoined) throw new ProductionInputError(`${worker.displayName} 该日工资已结算，重新参加须填写增加的提成；没有增加请取消勾选`);
        if (increase === null) continue;
        // 业主 2026-12-04 规则 4 选项 A：生产师傅本人与协作者同样处理，增加部分记待补发。
        const minimum = await lateDailyMinimumEvidence(tx, { workerId: row.workerId, workDate: job.workDate, recordSource: job.recordSource, amount: increase, settlement });
        const evidence: Prisma.InputJsonObject = { schemaVersion: 1, mode: 'SETTLED_DAY_ALLOCATION', jobId: job.id, workerName: worker.displayName, productionOwnerId: job.workerId,
          completedQty: job.completedQty.toString(), workDate, settlementId: settlement.id, settledWageAmount: existing?.amount?.toString() ?? null,
          settledWageCorrected: !!existing && isCorrectedWage(existing.snapshot), previousAmount: baseline, after: amount,
          settlementDailyMinimum: ((settlement.snapshot as Prisma.JsonObject | null)?.dailyMinimum ?? null) as Prisma.InputJsonValue | null,
          ...minimum, reason: input.reason, actorId: actor.id };
        const created = await tx.productionWageSupplement.create({ data: { jobId: job.id, workerId: row.workerId, workDate: job.workDate, settlementId: settlement.id,
          previousAmount: baseline, targetAmount: amount, commissionAmount: increase, expectedAmount: minimum.expectedAmount, evidence, reason: input.reason,
          requestKey: `${input.requestKey}:${row.workerId}`, createdById: actor.id } });
        supplementIds.push(created.id);
        continue;
      }
      if (row.expectedSettledAmount != null || existing?.settlementId) throw stale();
      const difference = new Decimal(amount).minus(existing?.amount?.toString() ?? '0').toFixed(2);
      const snapshot: Prisma.InputJsonObject = { schemaVersion: 1, mode: 'MANUAL_ALLOCATION', jobId: job.id, workerName: worker.displayName, productionOwnerId: job.workerId,
        completedQty: job.completedQty.toString(), workDate, before: existing?.amount?.toString() ?? null, after: amount, reason: input.reason, actorId: actor.id,
        // 未确认重新参加的人员保留更正记录，0 元行不能成为发薪依据；确认后另存原更正备查。
        ...(absent ? { correction: (existing!.snapshot as Prisma.JsonObject).correction }
          : row.rejoined ? { rejoined: { actorId: actor.id, reason: input.reason, previousCorrection: (existing!.snapshot as Prisma.JsonObject).correction } } : {}) };
      const wage = existing ? await tx.productionWage.update({ where: { id: existing.id }, data: { amount, revision: { increment: 1 }, snapshot } })
        : await tx.productionWage.create({ data: { jobId: job.id, workerId: row.workerId, workDate: job.workDate, amount, snapshot } });
      await tx.productionWageEntry.create({ data: { wageId: wage.id, amount: difference, actorId: actor.id, reason: input.reason, requestKey: `${input.requestKey}:${row.workerId}`, snapshot } });
    }
    await tx.productionDispatchBatch.create({ data: { id: `wage:${input.requestKey}`, requestHash, actorId: actor.id, result: { jobId: job.id, supplementIds } } });
    await tx.orderLog.create({ data: { orderId: job.orderId, operatorId: actor.id, action: 'PRODUCTION_WAGES_ALLOCATED', remark: input.reason, changedFields: { jobId: job.id, allocations, settledDaySupplements: supplementIds } } });
    return job.orderId;
  });
}

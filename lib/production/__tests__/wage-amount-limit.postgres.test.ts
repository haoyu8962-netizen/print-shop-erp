import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { db } from '@/lib/db';
import { lockPieceworkSettlement } from '@/lib/salary/piecework-settlement';
import { createPersonalPieceworkDraft, publishPersonalPieceworkDraft, savePersonalPieceworkDraft } from '@/lib/salary/personal-piecework-admin';
import { registerProductionCompletion } from '../completion-registration';
import { OperationReportingError } from '../operation-reporting';
import { completeOrderProductionAtPlan } from '../planned-completion';
import { isolatedDatabase } from './fixtures/assigned-production';
import { scanProduction } from './fixtures/scan-production';

vi.mock('server-only', () => ({}));
vi.mock('@/lib/notification/dispatch', () => ({ dispatchNotification: vi.fn() }));

const pg = isolatedDatabase ? describe : describe.skip;
const facts = scanProduction('wage_limit');
/** 其他套件不使用的日期。 */
const day = '2026-11-18';
const OVER_LIMIT = '计件金额超过可保存上限，本次没有登记。请核对件数；件数无误时，请管理员更正工价后重新登记';
/** 误填的工价：9,999 件可以保存，10,000 件超出工资金额上限。 */
const mistyped = { amount: '100000000', smallOrderAmount: '12', setupAmount: '5' };

async function pendingJob(partialRate: Parameters<typeof facts.newWorker>[1]) {
  const worker = await facts.newWorker('工价误填师傅', partialRate);
  const { orderId, jobs: [job] } = await facts.releasedOrder([worker], day);
  return { worker, orderId, jobId: job.id, revision: job.revision };
}
async function saved(jobId: string) {
  const job = await db.productionJob.findUniqueOrThrow({ where: { id: jobId }, include: { wages: true, factReview: true } });
  return { status: job.status, revision: job.revision, requested: job.requestedQty?.toString() ?? null, completed: job.completedQty?.toString() ?? null,
    wages: job.wages.map(wage => wage.amount?.toFixed(2) ?? null), review: job.factReview?.status ?? null };
}
const untouched = (revision: number) => ({ status: 'PENDING', revision, requested: null, completed: null, wages: [], review: null });

pg.sequential('登记提成超过可保存上限 · isolated PostgreSQL', { timeout: 60_000 }, () => {
  beforeAll(facts.createAccounts);

  it('补登记超过上限时说明原因并保持未登记，件数改正后可以登记', async () => {
    const { jobId, revision } = await pendingJob(mistyped);
    await expect(facts.register(jobId, 'BACKFILL', day, { quantity: '10000' })).rejects.toThrow(OVER_LIMIT);
    expect(await saved(jobId)).toEqual(untouched(revision));
    await facts.register(jobId, 'BACKFILL', day, { quantity: '9999' });
    expect(await saved(jobId)).toMatchObject({ status: 'COMPLETED', completed: '9999', wages: ['999900000005.00'] });
  });

  it('师傅上报的数量超过上限时不生成申请，工价更正后可以重新上报并核定', async () => {
    const { worker, jobId, revision } = await pendingJob(mistyped);
    const submit = () => registerProductionCompletion({ jobId, revision, quantity: '10000', mode: 'COMPLETE', reason: '逐箱清点' }, worker);
    await expect(submit()).rejects.toThrow(OVER_LIMIT);
    expect(await saved(jobId)).toEqual(untouched(revision));

    const draft = await createPersonalPieceworkDraft(worker.id, facts.admin);
    const corrected = await savePersonalPieceworkDraft({ workerId: worker.id, version: draft.version, updatedAt: draft.updatedAt, effectiveFrom: '', useUnifiedRates: false, publishNote: '更正误填的工价',
      partial: '0.007', partialSmall: '12', partialSetup: '5', full: '', bag: '', box: '' }, facts.admin);
    await publishPersonalPieceworkDraft({ workerId: worker.id, version: corrected.version, updatedAt: corrected.updatedAt }, facts.admin);
    await expect(submit()).resolves.toMatchObject({ status: 'REQUESTED' });
    await registerProductionCompletion({ jobId, revision: revision + 1, quantity: '10000', mode: 'APPROVE', reason: '数量无误' }, facts.admin);
    expect(await saved(jobId)).toMatchObject({ status: 'COMPLETED', completed: '10000', wages: ['75.00'] });
  });

  it('工资已锁定的日期补登记超过上限时，不留下无法补发的待办', async () => {
    const worker = await facts.newWorker('已锁定师傅', mistyped);
    await facts.attendance(worker.id, day);
    await lockPieceworkSettlement({ reporterId: worker.id, workDate: day, actor: facts.admin });
    const { jobs: [job] } = await facts.releasedOrder([worker], day);
    await expect(facts.register(job.id, 'BACKFILL', day, { quantity: '10000', confirmedSettledDay: true })).rejects.toThrow(OVER_LIMIT);
    expect(await saved(job.id)).toEqual(untouched(job.revision));
  });

  it('按计划数量代登记超过上限时，指出师傅和工序，整单保持未登记', async () => {
    const { orderId, jobId, revision } = await pendingJob({ amount: '9999999999.9999', smallOrderAmount: null, setupAmount: null });
    const order = await db.order.findUniqueOrThrow({ where: { id: orderId } });
    await expect(completeOrderProductionAtPlan({ orderId, expectedRevision: order.revision, expectedWorkOrderVersion: order.workOrderVersion,
      expectedProductionJobs: [{ id: jobId, revision }], idempotencyKey: randomUUID() }, facts.admin)).rejects.toThrow(`工价误填师傅（局部烫金）：${OVER_LIMIT}`);
    expect(await saved(jobId)).toEqual(untouched(revision));
  });

  it.each([
    { name: '按件计算的提成', rate: mistyped, quantity: 10_000 },
    { name: '加上装版费后的提成', rate: { ...mistyped, setupAmount: '9999999999' }, quantity: 9999 },
  ])('扫码报工时$name超过上限，返回可以处理的提示且不写入报工', async ({ rate, quantity }) => {
    const worker = await facts.newWorker('扫码师傅', rate);
    const { operations: { foiling: [operation] } } = await facts.releasedScanOrder([{ foilColors: ['亚金'], quantity, mode: 'SINGLE_STYLE', unitsPerPackage: 1 }]);
    const error = await facts.report(operation.id, worker, quantity, quantity).catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(OperationReportingError);
    expect((error as OperationReportingError).message).toBe(OVER_LIMIT);
    expect(await db.productionReport.count({ where: { operationId: operation.id } })).toBe(0);
  });
});

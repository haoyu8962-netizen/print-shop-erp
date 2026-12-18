import { randomUUID } from 'node:crypto';
import { Client } from 'pg';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { Role } from '@/generated/prisma/enums';
import { db } from '@/lib/db';
import { createAgentMonthlyBillCredit, resumeAgentMonthlyBillCreditAllocation } from '../commands';
import { confirmCurrentBill } from './confirm-current-bill';
import { AgentMonthlyBillAllocationUnfinishedError } from '../errors';
import { agentPeriodLockKey } from '../locks';
import { findUnfinishedAdjustments } from '../unfinished-adjustments';

vi.mock('server-only', () => ({}));

// 抵扣或补收先保存、再计入后续草稿；第二步失败时必须能继续，且不产生第二笔。只在一次性库上运行。
const url = process.env.DATABASE_URL;
const disposable = Boolean(url && /(?:^|_)(?:e2e|test|ci)(?:_|$)/.test(new URL(url).pathname.slice(1)));
const postgres = disposable ? describe : describe.skip;

const prefix = `bill_recovery_${randomUUID().replaceAll('-', '').slice(0, 16)}`;
const admin = { id: `${prefix}_admin`, role: Role.ADMIN };

async function settledOrder(agentUserId: string, period: string, amount: string) {
  const settledAt = new Date(`${period}-10T04:00:00.000Z`);
  await db.order.create({ data: {
    orderNo: `${agentUserId}-${period}`, customName: '分摊恢复', submitterId: agentUserId, createdById: admin.id, submitterRole: 'SALES',
    settlementType: 'EXTERNAL_SALES', billingMode: 'CHARGE', status: 'SETTLED',
    priceRevision: 1, pricingStatus: 'ADMIN_CONFIRMED', pricingConfirmedAt: settledAt, pricingConfirmedById: admin.id,
    processingAmount: amount, totalAmount: amount, confirmedFee: amount,
    settledFee: amount, settledAt, settlementContractVersion: 2, shippedAt: settledAt,
  } });
}

/** 来源月 100 元已确认；next 给出次月草稿的工单金额，不传则没有后续草稿。 */
async function prepare(name: string, next?: string) {
  const agentUserId = `${prefix}_${name}`;
  await db.user.create({ data: { id: agentUserId, username: agentUserId, displayName: '分摊恢复销售', password: 'not-a-login-hash', role: Role.SALES } });
  const createBill = async (period: string, amount: string) => {
    await settledOrder(agentUserId, period, amount);
    return (await db.agentMonthlyBill.create({ data: {
      agentUserId, period, agentUsernameSnapshot: agentUserId, agentDisplayNameSnapshot: '分摊恢复销售',
    }, select: { id: true } })).id;
  };
  const sourceBillId = await createBill('2001-02', '100.00');
  await confirmCurrentBill(sourceBillId, admin);
  const itemId = (await db.agentMonthlyBillItem.findFirstOrThrow({ where: { billId: sourceBillId }, select: { id: true } })).id;
  let nextBillId: string | undefined;
  if (next) {
    nextBillId = await createBill('2001-03', next);
    const order = await db.order.findUniqueOrThrow({ where: { orderNo: `${agentUserId}-2001-03` } });
    await db.agentMonthlyBillItem.create({ data: {
      billId: nextBillId, orderId: order.id, orderNoSnapshot: order.orderNo, workOrderVersionSnapshot: order.workOrderVersion,
      orderStatusSnapshot: 'SETTLED', settledFeeSnapshot: next, settledAtSnapshot: order.settledAt!,
    } });
    await db.agentMonthlyBill.update({ where: { id: nextBillId }, data: { memberSubtotal: next, totalAmount: next } });
  }
  const record = (direction: 'CREDIT' | 'SURCHARGE', amount: string, idempotencyKey: string = randomUUID()) =>
    createAgentMonthlyBillCredit({ expectedBillId: sourceBillId, sourceItemId: itemId, direction, amount, reason: '少收快递费', idempotencyKey }, admin);
  const unfinished = () => findUnfinishedAdjustments({ itemId, agentUserId, period: '2001-02' });
  const ledger = async () => ({
    credits: (await db.agentMonthlyBillCredit.findMany({ where: { sourceItemId: itemId }, orderBy: { createdAt: 'asc' } })).map((row) => row.requestedAmount.toFixed(2)),
    allocations: (await db.agentMonthlyBillAdjustment.findMany({ where: { credit: { sourceItemId: itemId } }, orderBy: { createdAt: 'asc' } })).map((row) => row.amount.toFixed(2)),
    total: nextBillId ? (await db.agentMonthlyBill.findUniqueOrThrow({ where: { id: nextBillId } })).totalAmount.toFixed(2) : null,
  });
  return { agentUserId, sourceBillId, nextBillId, itemId, record, unfinished, ledger };
}

type Scenario = Awaited<ReturnType<typeof prepare>>;

/** 另一连接占用次月账单，等分摊开始等待后取消该语句，使保存成功而计入失败。 */
async function interruptAllocation<T>(scenario: Scenario, submit: () => Promise<T>) {
  const holder = new Client({ connectionString: url });
  await holder.connect();
  try {
    await holder.query('BEGIN');
    await holder.query('SELECT pg_advisory_xact_lock(hashtext($1))', [agentPeriodLockKey(scenario.agentUserId, '2001-03')]);
    const pending = submit().then(() => null, (error: unknown) => error);
    await vi.waitFor(async () => {
      const cancelled = await holder.query<{ done: boolean }>(
        `SELECT pg_cancel_backend(waiting.pid) AS done FROM pg_locks waiting
          WHERE waiting.locktype='advisory' AND NOT waiting.granted AND pg_backend_pid() = ANY(pg_blocking_pids(waiting.pid))`,
      );
      expect(cancelled.rows).toEqual([{ done: true }]);
    }, { timeout: 15_000, interval: 50 });
    return await pending;
  } finally {
    await holder.query('ROLLBACK');
    await holder.end();
  }
}

// 确认账单要等全库唯一的结算截止锁，同时运行的其他账单套件会让这里排队。
postgres.sequential('抵扣与补收计入中断后的恢复', { timeout: 30_000 }, () => {
  beforeAll(async () => {
    await db.user.create({ data: { id: admin.id, username: admin.id, displayName: '分摊恢复管理员', password: 'not-a-login-hash', role: Role.ADMIN } });
  });

  it('补收保存后计入失败，只能继续计入，恢复后仍可登记独立的同额补收', async () => {
    const scenario = await prepare('surcharge', '20.00');
    const error = await interruptAllocation(scenario, () => scenario.record('SURCHARGE', '10.00'));
    expect(error).toBeInstanceOf(AgentMonthlyBillAllocationUnfinishedError);
    const { creditId } = error as AgentMonthlyBillAllocationUnfinishedError;
    expect(await scenario.ledger()).toEqual({ credits: ['10.00'], allocations: [], total: '20.00' });
    expect(await scenario.unfinished()).toEqual([expect.objectContaining({ creditId, requestedAmount: '10.00', reason: '少收快递费' })]);

    await expect(scenario.record('SURCHARGE', '10.00')).rejects.toThrow('该工单有一笔补收已保存，尚未计入后续账单');
    expect((await scenario.ledger()).credits).toEqual(['10.00']);

    const resume = () => resumeAgentMonthlyBillCreditAllocation({ expectedBillId: scenario.sourceBillId, creditId }, admin);
    const once = { credits: ['10.00'], allocations: ['10.00'], total: '30.00' };
    await expect(resume()).resolves.toMatchObject({ requestedAmount: '10.00', creditAllocated: true, allocatedBillIds: [scenario.nextBillId] });
    expect(await scenario.ledger()).toEqual(once);
    expect(await scenario.unfinished()).toEqual([]);
    await Promise.all([resume(), resume()]);
    expect(await scenario.ledger()).toEqual(once);

    await expect(scenario.record('SURCHARGE', '10.00')).resolves.toMatchObject({ creditAllocated: true });
    expect(await scenario.ledger()).toEqual({ credits: ['10.00', '10.00'], allocations: ['10.00', '10.00'], total: '40.00' });

    // 次月确认后重试仍如实报告已计入，不改动已确认账单。
    await confirmCurrentBill(scenario.nextBillId!, admin);
    await expect(resume()).resolves.toMatchObject({ creditAllocated: true, allocatedBillIds: [] });
    expect((await scenario.ledger()).total).toBe('40.00');
  });

  it('原请求标识重试只补做计入', async () => {
    const scenario = await prepare('replay', '20.00');
    const key = randomUUID();
    await interruptAllocation(scenario, () => scenario.record('SURCHARGE', '10.00', key));
    await expect(scenario.record('SURCHARGE', '10.00', key)).resolves.toMatchObject({ creditAllocated: true });
    expect(await scenario.ledger()).toEqual({ credits: ['10.00'], allocations: ['10.00'], total: '30.00' });
  });

  it('抵扣计入中断后同样继续原记录', async () => {
    const scenario = await prepare('credit', '20.00');
    const error = await interruptAllocation(scenario, () => scenario.record('CREDIT', '10.00')) as AgentMonthlyBillAllocationUnfinishedError;
    expect(error.message).toContain('抵扣已保存，无需重新录入');
    expect(await scenario.unfinished()).toHaveLength(1);
    await resumeAgentMonthlyBillCreditAllocation({ expectedBillId: scenario.sourceBillId, creditId: error.creditId }, admin);
    expect(await scenario.ledger()).toEqual({ credits: ['-10.00'], allocations: ['-10.00'], total: '10.00' });
  });

  it('没有后续草稿或草稿已无可抵扣金额时属于正常等待，不影响继续登记', async () => {
    const waiting = await prepare('no_draft');
    await expect(waiting.record('SURCHARGE', '10.00')).resolves.toMatchObject({ creditAllocated: false });
    expect(await waiting.unfinished()).toEqual([]);
    await waiting.record('SURCHARGE', '10.00');
    expect((await waiting.ledger()).credits).toEqual(['10.00', '10.00']);

    const exhausted = await prepare('exhausted', '20.00');
    await exhausted.record('CREDIT', '30.00');
    expect(await exhausted.unfinished()).toEqual([]);
    await exhausted.record('CREDIT', '10.00');
    expect(await exhausted.ledger()).toEqual({ credits: ['-30.00', '-10.00'], allocations: ['-20.00'], total: '0.00' });
  });

  it('抵扣只计入一部分时报告已计入与剩余金额，后月确认后重试仍计入原有分摊', async () => {
    const scenario = await prepare('partial', '20.00');
    const key = randomUUID();
    await expect(scenario.record('CREDIT', '30.00', key)).resolves.toMatchObject({
      creditAllocated: true,
      allocation: { requested: '30.00', confirmed: '0.00', pending: '20.00', remaining: '10.00' },
    });
    expect(await scenario.ledger()).toEqual({ credits: ['-30.00'], allocations: ['-20.00'], total: '0.00' });

    await confirmCurrentBill(scenario.nextBillId!, admin);
    await expect(scenario.record('CREDIT', '30.00', key)).resolves.toMatchObject({
      creditAllocated: true,
      allocatedBillIds: [],
      allocation: { requested: '30.00', confirmed: '20.00', pending: '0.00', remaining: '10.00' },
    });
    expect(await scenario.ledger()).toEqual({ credits: ['-30.00'], allocations: ['-20.00'], total: '0.00' });
  });

  it('拒绝用其他账单或非管理员身份继续计入', async () => {
    const scenario = await prepare('ownership', '20.00');
    const { creditId } = await scenario.record('SURCHARGE', '10.00');
    await expect(resumeAgentMonthlyBillCreditAllocation({ expectedBillId: scenario.nextBillId!, creditId }, admin))
      .rejects.toThrow('抵扣或补收记录不属于当前账单');
    await expect(resumeAgentMonthlyBillCreditAllocation({ expectedBillId: scenario.sourceBillId, creditId: 'missing' }, admin))
      .rejects.toThrow('抵扣或补收记录不属于当前账单');
    await expect(resumeAgentMonthlyBillCreditAllocation({ expectedBillId: scenario.sourceBillId, creditId }, { id: scenario.agentUserId, role: Role.SALES }))
      .rejects.toThrow('只有管理员可以操作代理商月度账单');
  });
});

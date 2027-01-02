import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AgentMonthlyBillStatus,
  OrderBillingMode,
  OrderSettlementType,
  OrderStatus,
  Role,
} from '../../../generated/prisma/enums';

const { tx, dbMock, events } = vi.hoisted(() => {
  const events: string[] = [];
  const tx = {
    order: { findMany: vi.fn(), groupBy: vi.fn() },
    $executeRaw: vi.fn(),
    $queryRaw: vi.fn(),
    agentMonthlyBill: {
      findMany: vi.fn(),
      findUnique: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
    },
    user: { findMany: vi.fn() },
    agentMonthlyBillItem: {
      findMany: vi.fn(),
      findFirst: vi.fn(),
      deleteMany: vi.fn(),
      aggregate: vi.fn(),
    },
    agentMonthlyBillCredit: { findFirst: vi.fn(), findMany: vi.fn() },
    agentMonthlyBillAdjustment: {
      deleteMany: vi.fn(),
      create: vi.fn(),
      aggregate: vi.fn(),
    },
  };
  return {
    events,
    tx,
    dbMock: { $transaction: vi.fn(async (callback) => callback(tx)) },
  };
});

vi.mock('@/lib/db', () => ({ db: dbMock }));
vi.mock('@/lib/finance/settlement-cutoff-lock', () => ({
  lockSettlementCutoffExclusive: vi.fn(async () => {
    events.push('cutoff');
  }),
}));
vi.mock('../locks', () => ({
  lockAgentPeriod: vi.fn(async () => events.push('period')),
  lockAgentBill: vi.fn(async () => events.push('bill')),
  lockAgentBillCredit: vi.fn(async () => events.push('credit')),
}));

import { allocateOutstandingCreditsInTx, generateAgentMonthlyBillsForPeriod, synchronizeDraftBillInTx } from '../generation';
import { lockAgentBillCredit } from '../locks';

const ORDER = {
  id: 'order-1',
  orderNo: 'GD-260501-001',
  customName: '节日礼盒',
  submitterId: 'agent-1',
  status: OrderStatus.SETTLED,
  customerRef: '客户甲',
  workOrderVersion: 2,
  settledFee: '25.00',
  processingAmount: '20.00',
  totalAmount: '25.00',
  customerCharges: [{ amount: '5.00', description: '运费' }],
  settledAt: new Date('2026-05-01T00:00:00.000Z'),
};

beforeEach(() => {
  events.length = 0;
  vi.clearAllMocks();
  tx.order.groupBy.mockImplementation(async () => {
    events.push('agents');
    return [{ submitterId: ORDER.submitterId }];
  });
  tx.order.findMany.mockResolvedValue([ORDER]);
  tx.$queryRaw.mockResolvedValue([]);
  tx.agentMonthlyBill.findMany.mockResolvedValue([]);
  tx.user.findMany.mockResolvedValue([
    { id: 'agent-1', username: 'sales01', displayName: '代理商一' },
  ]);
  tx.agentMonthlyBill.findUnique
    .mockReset()
    .mockResolvedValueOnce(null)
    .mockResolvedValue({ status: AgentMonthlyBillStatus.DRAFT });
  tx.agentMonthlyBill.create.mockResolvedValue({
    id: 'bill-1',
    agentUserId: 'agent-1',
    period: '2026-05',
    status: AgentMonthlyBillStatus.DRAFT,
    memberSubtotal: '0.00',
    adjustmentAmount: '0.00',
    totalAmount: '0.00',
  });
  tx.agentMonthlyBillItem.findMany.mockResolvedValue([]);
  tx.agentMonthlyBillItem.deleteMany.mockResolvedValue({ count: 0 });
  tx.agentMonthlyBillItem.findFirst.mockResolvedValue(null);
  tx.agentMonthlyBillCredit.findMany.mockResolvedValue([]);
  tx.agentMonthlyBillAdjustment.deleteMany.mockResolvedValue({ count: 0 });
  tx.agentMonthlyBillItem.aggregate.mockResolvedValue({
    _sum: { settledFeeSnapshot: '25.00' },
  });
  tx.agentMonthlyBillAdjustment.aggregate.mockResolvedValue({
    _sum: { amount: null },
  });
  tx.agentMonthlyBill.update.mockResolvedValue({ id: 'bill-1' });
});

describe('generateAgentMonthlyBillsForPeriod', () => {
  it('locks the cutoff before scanning and uses only settled v2 truth fields', async () => {
    tx.order.findMany.mockImplementation(async (args) => {
      events.push('scan');
      expect(args.where).toMatchObject({
        settlementType: OrderSettlementType.EXTERNAL_SALES,
        billingMode: OrderBillingMode.CHARGE,
        status: { in: [OrderStatus.SETTLED, OrderStatus.CANCELLED] },
        settledFee: { not: null },
        settledAt: {
          gte: new Date('2026-04-30T16:00:00.000Z'),
          lt: new Date('2026-05-31T16:00:00.000Z'),
        },
      });
      return [ORDER];
    });

    await expect(
      generateAgentMonthlyBillsForPeriod(
        '2026-05',
        { id: 'admin-1', role: Role.ADMIN },
        { now: new Date('2026-06-02T00:00:00.000Z') },
      ),
    ).resolves.toEqual({
      period: '2026-05',
      errors: [],
      unchanged: [],
      generated: [
        expect.objectContaining({
          billId: 'bill-1',
          agentUserId: 'agent-1',
          orderCount: 1,
          totalAmount: '25.00',
          created: true,
        }),
      ],
    });

    expect(events[0]).toBe('cutoff');
    expect(events.indexOf('period')).toBeGreaterThan(events.indexOf('agents'));
    expect(events.indexOf('scan')).toBeGreaterThan(events.indexOf('period'));
    expect(tx.order.findMany).toHaveBeenCalledOnce();
    expect(events.indexOf('bill')).toBeGreaterThan(events.indexOf('period'));
    expect(tx.$executeRaw).toHaveBeenCalledOnce();
    expect(tx.$executeRaw.mock.calls[0].slice(2)).toEqual(['bill-1', 'bill-1']);
    // 客户名称/简称已不展示，但确认触发器仍要求快照与 Order.customerRef 一致
    // （IS DISTINCT FROM 比对），生成必须照旧逐字写入，不能省略或改写。
    const member = JSON.parse(tx.$executeRaw.mock.calls[0][1])[0];
    expect(member.settledFeeSnapshot).toBe('25.00');
    expect(member.settledAtSnapshot).toBe(ORDER.settledAt.toISOString());
    expect(member.settlementDetailSnapshot).toEqual({
      schemaVersion: 1, orderName: '节日礼盒', processingAmount: '20.00',
      charges: [{ description: '运费', amount: '5.00' }],
    });
    expect(member.customerRefSnapshot).toBe(ORDER.customerRef);
  });

  it('fails closed when a frozen month has a newly visible candidate', async () => {
    tx.agentMonthlyBill.findMany.mockResolvedValue([
      { id: 'bill-1', agentUserId: 'agent-1' },
    ]);
    tx.agentMonthlyBill.findUnique.mockReset().mockResolvedValue({
      id: 'bill-1',
      agentUserId: 'agent-1',
      period: '2026-05',
      status: AgentMonthlyBillStatus.CONFIRMED,
      memberSubtotal: '0.00',
      adjustmentAmount: '0.00',
      totalAmount: '0.00',
    });
    tx.agentMonthlyBillItem.findMany.mockResolvedValue([]);

    await expect(
      generateAgentMonthlyBillsForPeriod(
        '2026-05',
        { id: 'admin-1', role: Role.ADMIN },
        { now: new Date('2026-06-02T00:00:00.000Z') },
      ),
    ).rejects.toThrow(/GD-260501-001.*尚未入账/);
    expect(tx.$executeRaw).not.toHaveBeenCalled();
    expect(tx.agentMonthlyBill.update).not.toHaveBeenCalled();
  });

  it('lists a verified frozen bill as unchanged, never as generated or updated', async () => {
    tx.agentMonthlyBill.findMany.mockResolvedValue([{ id: 'bill-1', agentUserId: 'agent-1' }]);
    tx.agentMonthlyBill.findUnique.mockReset().mockResolvedValue({
      id: 'bill-1',
      agentUserId: 'agent-1',
      period: '2026-05',
      status: AgentMonthlyBillStatus.CONFIRMED,
      memberSubtotal: '25.00',
      adjustmentAmount: '0.00',
      totalAmount: '25.00',
    });
    tx.agentMonthlyBillItem.findMany.mockResolvedValue([{ orderId: ORDER.id }]);

    const result = await generateAgentMonthlyBillsForPeriod(
      '2026-05',
      { id: 'admin-1', role: Role.ADMIN },
      { now: new Date('2026-06-02T00:00:00.000Z') },
    );
    expect(result.generated).toEqual([]);
    expect(result.unchanged).toEqual([
      expect.objectContaining({ billId: 'bill-1', status: AgentMonthlyBillStatus.CONFIRMED, orderCount: 1, created: false }),
    ]);
    expect(tx.$executeRaw).not.toHaveBeenCalled();
    expect(tx.agentMonthlyBillItem.deleteMany).not.toHaveBeenCalled();
    expect(tx.agentMonthlyBill.update).not.toHaveBeenCalled();
  });
});

it.each([
  { processingAmount: '20.00', totalAmount: '25.00', customerCharges: [{ amount: '4.99' }] },
  { processingAmount: '20.00', totalAmount: '26.00', customerCharges: [{ amount: '6.00' }] },
  { processingAmount: 'NaN', totalAmount: '25.00', customerCharges: [] },
  { processingAmount: '20.00', totalAmount: '25.00', customerCharges: [{ amount: 'NaN' }] },
])('refuses an inconsistent order before creating or rewriting its agent bill: %j', async (facts) => {
  tx.order.findMany.mockResolvedValue([{ ...ORDER, ...facts }]);
  const result = await generateAgentMonthlyBillsForPeriod('2026-05', { id: 'admin-1', role: Role.ADMIN }, { now: new Date('2026-06-02T00:00:00Z') });
  expect(result).toMatchObject({ generated: [], errors: [{ agentUserId: 'agent-1', message: expect.stringContaining(ORDER.orderNo) }] });
  expect(tx.agentMonthlyBill.create).not.toHaveBeenCalled();
  expect(tx.$executeRaw).not.toHaveBeenCalled();
  expect(tx.agentMonthlyBillItem.deleteMany).not.toHaveBeenCalled();
});

it('keeps a corrupt agent untouched while generating another consistent agent', async () => {
  tx.order.groupBy.mockResolvedValue([{ submitterId: 'agent-1' }, { submitterId: 'agent-2' }]);
  const rows = [ORDER, { ...ORDER, id: 'bad', orderNo: 'GD-BAD', submitterId: 'agent-2', settledFee: '99.00' }];
  tx.order.findMany.mockImplementation(async ({ where }) => rows.filter(order => !where.submitterId || order.submitterId === where.submitterId));
  const result = await generateAgentMonthlyBillsForPeriod('2026-05', { id: 'admin', role: Role.ADMIN }, { now: new Date('2026-06-02T00:00:00Z') });
  expect(result.generated.map(row => row.agentUserId)).toEqual(['agent-1']);
  expect(result.errors).toEqual([{ agentUserId: 'agent-2', message: expect.stringContaining('GD-BAD') }]);
  expect(tx.$executeRaw).toHaveBeenCalledTimes(1);
});

it('rejects direct draft synchronization before removing existing members', async () => {
  tx.agentMonthlyBill.findUnique.mockReset().mockResolvedValue({ status: AgentMonthlyBillStatus.DRAFT });
  tx.order.findMany.mockResolvedValue([{ ...ORDER, totalAmount: '99.00' }]);
  // The same eligibility guard protects manual confirmation, not just cron.
  await expect(synchronizeDraftBillInTx(tx as never, { billId: 'bill-1', agentUserId: 'agent-1', period: '2026-05' })).rejects.toThrow(ORDER.orderNo);
  expect(tx.agentMonthlyBillItem.deleteMany).not.toHaveBeenCalled();
  expect(tx.$executeRaw).not.toHaveBeenCalled();
});

it('bills a cancellation from its final fee without requiring an original quote', async () => {
  tx.order.findMany.mockResolvedValue([{ ...ORDER, status: OrderStatus.CANCELLED, settledFee: '12.34', processingAmount: '100.00', totalAmount: '100.00',
    customerCharges: [{ description: '待报价', amount: null, status: 'PENDING_AMOUNT' }] }]);
  tx.agentMonthlyBillItem.aggregate.mockResolvedValue({ _sum: { settledFeeSnapshot: '12.34' } });
  const result = await generateAgentMonthlyBillsForPeriod('2026-05', { id: 'admin', role: Role.ADMIN }, { now: new Date('2026-06-02T00:00:00Z') });
  expect(result.errors).toEqual([]);
  expect(result.generated).toEqual([expect.objectContaining({ totalAmount: '12.34' })]);
  const member = JSON.parse(tx.$executeRaw.mock.calls[0][1])[0];
  expect(member.settlementDetailSnapshot).toEqual({ schemaVersion: 2, kind: 'CANCELLATION', orderName: ORDER.customName, settlementAmount: '12.34' });
});
it('excludes waived charges from normal bill evidence and eligibility totals', async () => {
  tx.order.findMany.mockResolvedValue([{ ...ORDER, customerCharges: [...ORDER.customerCharges, { description: '免收', amount: '100', status: 'WAIVED' }] }]);
  const result = await generateAgentMonthlyBillsForPeriod('2026-05', { id: 'admin', role: Role.ADMIN }, { now: new Date('2026-06-02T00:00:00Z') });
  expect(result.errors).toEqual([]);
  expect(JSON.parse(tx.$executeRaw.mock.calls[0][1])[0].settlementDetailSnapshot.charges).toEqual([{ description: '运费', amount: '5.00' }]);
});
it('rejects an unpriced normal charge before any bill write', async () => {
  tx.order.findMany.mockResolvedValue([{ ...ORDER, customerCharges: [{ description: '待报价', amount: null, status: 'PENDING_AMOUNT' }] }]);
  const result = await generateAgentMonthlyBillsForPeriod('2026-05', { id: 'admin', role: Role.ADMIN }, { now: new Date('2026-06-02T00:00:00Z') });
  expect(result.errors).toHaveLength(1);
  expect(tx.agentMonthlyBill.create).not.toHaveBeenCalled();
  expect(tx.$executeRaw).not.toHaveBeenCalled();
});

it('按较小批次写入已核对的快照，保留尾批及名称中的特殊字符', async () => {
  const rows = Array.from({ length: 251 }, (_, n) => ({
    ...ORDER, id: String(n).padStart(4, '0'), customName: `礼盒 "${n}"\n蓝色`,
  }));
  tx.order.findMany.mockResolvedValueOnce(rows);
  tx.agentMonthlyBillItem.aggregate.mockResolvedValueOnce({ _sum: { settledFeeSnapshot: '6275.00' } });
  const result = await generateAgentMonthlyBillsForPeriod('2026-05', { id: 'admin', role: Role.ADMIN }, { now: new Date('2026-06-02T00:00:00Z') });
  expect(result.generated[0]).toMatchObject({ orderCount: 251, totalAmount: '6275.00' });
  const writes = tx.$executeRaw.mock.calls.map(call => JSON.parse(call[1]));
  expect(writes.map(batch => batch.length)).toEqual([125, 125, 1]);
  expect(writes.flat().map(row => [row.orderId, row.settlementDetailSnapshot.orderName]))
    .toEqual(rows.map(row => [row.id, row.customName]));
});

it('按主键读取下一批，第二批金额异常时不改变此前的草稿', async () => {
  tx.order.findMany.mockResolvedValueOnce(Array.from({ length: 1_000 }, (_, n) => ({ ...ORDER, id: String(n).padStart(4, '0') })))
    .mockResolvedValueOnce([{ ...ORDER, id: '1000', settledFee: '26.00' }]);
  const result = await generateAgentMonthlyBillsForPeriod('2026-05', { id: 'admin', role: Role.ADMIN }, { now: new Date('2026-06-02T00:00:00Z') });
  expect(tx.order.findMany.mock.calls[1][0]).toMatchObject({ where: { id: { gt: '0999' } }, take: 1000 });
  expect(result.errors).toHaveLength(1);
  expect(tx.$executeRaw).not.toHaveBeenCalled();
  expect(tx.agentMonthlyBill.create).not.toHaveBeenCalled();
  expect(tx.agentMonthlyBillItem.deleteMany).not.toHaveBeenCalled();
});

it('月合计超过金额字段范围时只拒绝这一位销售，并保留原有明细', async () => {
  tx.order.groupBy.mockResolvedValue([{ submitterId: 'agent-1' }, { submitterId: 'agent-2' }]);
  tx.order.findMany.mockImplementation(async ({ where }) => where.submitterId === 'agent-1' ? [ORDER]
    : ['a', 'b'].map(id => ({ ...ORDER, id, submitterId: 'agent-2', customerCharges: [],
      processingAmount: '5000000000.00', totalAmount: '5000000000.00', settledFee: '5000000000.00' })));
  const result = await generateAgentMonthlyBillsForPeriod('2026-05', { id: 'admin', role: Role.ADMIN }, { now: new Date('2026-06-02T00:00:00Z') });
  expect(result.generated.map(row => row.agentUserId)).toEqual(['agent-1']);
  expect(result.errors).toEqual([{
    agentUserId: 'agent-2',
    message: '销售 agent-2：工单合计 ¥ 10,000,000,000.00 超出账单金额上限 ¥ 9,999,999,999.99，请核对工单结算金额',
  }]);
  expect(tx.agentMonthlyBill.create).toHaveBeenCalledOnce();
  expect(tx.$executeRaw).toHaveBeenCalledOnce();
});

it('另一张账单已占用的工单不允许迁入当前草稿', async () => {
  tx.agentMonthlyBillItem.findFirst.mockResolvedValueOnce({ orderId: ORDER.id });
  await expect(generateAgentMonthlyBillsForPeriod('2026-05', { id: 'admin', role: Role.ADMIN }, { now: new Date('2026-06-02T00:00:00Z') }))
    .rejects.toThrow('已列入其他账单');
  expect(tx.$executeRaw).not.toHaveBeenCalled();
  expect(tx.agentMonthlyBillItem.deleteMany).not.toHaveBeenCalled();
});

// 业主 2026-10-01：补收（正数）先全额计入草稿账单并提高可抵扣额度，抵扣（负数）再在额度内分摊。
it('allocates surcharges in full before capping credits by the raised capacity', async () => {
  tx.agentMonthlyBill.findUnique.mockReset().mockResolvedValue({ status: AgentMonthlyBillStatus.DRAFT });
  tx.agentMonthlyBillItem.aggregate.mockResolvedValue({ _sum: { settledFeeSnapshot: '50.00' } });
  const source = { sourceItem: { bill: { period: '2026-05' } } };
  tx.agentMonthlyBillCredit.findMany.mockResolvedValue([
    { id: 'credit-a', requestedAmount: '-100.00', createdAt: new Date('2026-05-02'), allocations: [], ...source },
    { id: 'surcharge-b', requestedAmount: '30.00', createdAt: new Date('2026-05-03'), allocations: [], ...source },
    { id: 'surcharge-done', requestedAmount: '10.00', createdAt: new Date('2026-05-01'), allocations: [{ billId: 'older-bill', amount: '10.00' }], ...source },
  ]);
  tx.agentMonthlyBillAdjustment.aggregate.mockResolvedValue({ _sum: { amount: '-50.00' } });

  await allocateOutstandingCreditsInTx(tx as never, { billId: 'bill-6', agentUserId: 'agent-1', period: '2026-06' });

  expect(tx.agentMonthlyBillAdjustment.create.mock.calls.map(([args]) => args.data)).toEqual([
    { billId: 'bill-6', creditId: 'surcharge-b', amount: '30.00' },
    { billId: 'bill-6', creditId: 'credit-a', amount: '-80.00' },
  ]);
  expect(tx.agentMonthlyBill.update).toHaveBeenCalledWith(expect.objectContaining({
    data: { memberSubtotal: '50.00', adjustmentAmount: '-50.00', totalAmount: '0.00' },
  }));
});

// Codex 审查 P2：分摊额度在持有来源锁之后再读；补收只进来源之后最早的草稿账单。
it('reads allocations only after locking every source, and leaves a surcharge for an earlier open draft', async () => {
  tx.agentMonthlyBill.findUnique.mockReset().mockResolvedValue({ status: AgentMonthlyBillStatus.DRAFT });
  tx.agentMonthlyBillItem.aggregate.mockResolvedValue({ _sum: { settledFeeSnapshot: '50.00' } });
  tx.agentMonthlyBillCredit.findMany
    .mockResolvedValueOnce([{ id: 'surcharge-b' }, { id: 'credit-a' }])
    .mockResolvedValueOnce([
      { id: 'credit-a', requestedAmount: '-20.00', createdAt: new Date('2026-05-02'), allocations: [], sourceItem: { bill: { period: '2026-05' } } },
      { id: 'surcharge-b', requestedAmount: '30.00', createdAt: new Date('2026-05-03'), allocations: [], sourceItem: { bill: { period: '2026-05' } } },
    ]);
  // 6 月草稿仍在：本次重排的是 7 月，补收要留给 6 月。
  tx.agentMonthlyBill.findMany.mockResolvedValue([{ period: '2026-06' }]);
  tx.agentMonthlyBillAdjustment.aggregate.mockResolvedValue({ _sum: { amount: '-20.00' } });

  await allocateOutstandingCreditsInTx(tx as never, { billId: 'bill-7', agentUserId: 'agent-1', period: '2026-07' });

  const lock = vi.mocked(lockAgentBillCredit);
  expect(lock.mock.calls.map(([, id]) => id)).toEqual(['credit-a', 'surcharge-b']);
  const allocationRead = tx.agentMonthlyBillCredit.findMany.mock.invocationCallOrder[1];
  expect(Math.max(...lock.mock.invocationCallOrder)).toBeLessThan(allocationRead);
  expect(tx.agentMonthlyBillCredit.findMany.mock.calls[1][0].where).toEqual({ id: { in: ['credit-a', 'surcharge-b'] } });
  expect(tx.agentMonthlyBillAdjustment.create.mock.calls.map(([args]) => args.data)).toEqual([
    { billId: 'bill-7', creditId: 'credit-a', amount: '-20.00' },
  ]);
});

// Codex 审查 P2：录入后工单合计又增长（如结算更正）时，放不进本账单存储上限的补收整笔留待之后，
// 账单生成 / 确认不能因溢出失败。
it('defers a surcharge that would push the draft past the bill amount column limit', async () => {
  tx.agentMonthlyBill.findUnique.mockReset().mockResolvedValue({ status: AgentMonthlyBillStatus.DRAFT });
  tx.agentMonthlyBillItem.aggregate.mockResolvedValue({ _sum: { settledFeeSnapshot: '9999999000.00' } });
  tx.agentMonthlyBillCredit.findMany.mockResolvedValue([
    { id: 'surcharge-big', requestedAmount: '1000.00', createdAt: new Date('2026-05-02'), allocations: [], sourceItem: { bill: { period: '2026-05' } } },
    { id: 'surcharge-small', requestedAmount: '999.99', createdAt: new Date('2026-05-03'), allocations: [], sourceItem: { bill: { period: '2026-05' } } },
  ]);

  await allocateOutstandingCreditsInTx(tx as never, { billId: 'bill-6', agentUserId: 'agent-1', period: '2026-06' });

  expect(tx.agentMonthlyBillAdjustment.create.mock.calls.map(([args]) => args.data)).toEqual([
    { billId: 'bill-6', creditId: 'surcharge-small', amount: '999.99' },
  ]);
});

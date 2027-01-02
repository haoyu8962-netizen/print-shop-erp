import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Role } from '@/generated/prisma/enums';
import { db } from '@/lib/db';
import { createAgentMonthlyBillCredit, markAgentMonthlyBillPaid } from '../commands';
import { generateAgentMonthlyBillsForPeriod } from '../generation';
import { confirmCurrentBill } from './confirm-current-bill';
import { removeDraftBills } from './remove-draft-bills';

vi.mock('server-only', () => ({}));

// 写入真实数据行并经过触发器（含 20261001120000_agent_bill_surcharge），只在一次性库上运行。
const url = process.env.DATABASE_URL;
const disposable = Boolean(url && /(?:^|_)(?:e2e|test|ci)(?:_|$)/.test(new URL(url).pathname.slice(1)));
const postgres = disposable ? describe : describe.skip;

const prefix = `bill_surcharge_${randomUUID().replaceAll('-', '').slice(0, 16)}`;
const adminId = `${prefix}_admin`;
const salesId = `${prefix}_sales`;
const admin = { id: adminId, role: Role.ADMIN };
const settledAt = new Date('2001-02-10T04:00:00.000Z');

postgres.sequential('agent bill surcharge · real schema and triggers (owner 2026-10-01)', () => {
  let sourceBillId: string;
  let sourceItemId: string;
  let nextBillId: string;
  let initialSurcharge: Awaited<ReturnType<typeof createAgentMonthlyBillCredit>>;

  beforeAll(async () => {
    await db.user.createMany({ data: [
      { id: adminId, username: adminId, displayName: '补收测试管理员', password: 'not-a-login-hash', role: Role.ADMIN },
      { id: salesId, username: salesId, displayName: '补收测试销售', password: 'not-a-login-hash', role: Role.SALES },
    ] });
    await db.order.create({ data: {
      orderNo: `${prefix}-1`, customName: '补收验收', submitterId: salesId, createdById: adminId, submitterRole: 'SALES',
      settlementType: 'EXTERNAL_SALES', billingMode: 'CHARGE', status: 'SETTLED',
      priceRevision: 1, pricingStatus: 'ADMIN_CONFIRMED', pricingConfirmedAt: settledAt, pricingConfirmedById: adminId,
      processingAmount: '100.00', totalAmount: '100.00', confirmedFee: '100.00',
      settledFee: '100.00', settledAt, settlementContractVersion: 2, shippedAt: settledAt,
    } });
    const source = await db.agentMonthlyBill.create({ data: {
      agentUserId: salesId, period: '2001-02', agentUsernameSnapshot: salesId, agentDisplayNameSnapshot: '补收测试销售',
    }, select: { id: true } });
    sourceBillId = source.id;
    await confirmCurrentBill(sourceBillId, admin);
    sourceItemId = (await db.agentMonthlyBillItem.findFirstOrThrow({ where: { billId: sourceBillId }, select: { id: true } })).id;
    nextBillId = (await db.agentMonthlyBill.create({ data: {
      agentUserId: salesId, period: '2001-03', agentUsernameSnapshot: salesId, agentDisplayNameSnapshot: '补收测试销售',
    }, select: { id: true } })).id;
    initialSurcharge = await request('SURCHARGE', '15.00');
  });

  afterAll(async () => {
    // 次月草稿可删；已确认的来源账单受触发器保护，按唯一前缀留在一次性库里。
    await removeDraftBills(salesId, [nextBillId]);
  });

  const request = (direction: 'CREDIT' | 'SURCHARGE', amount: string) => createAgentMonthlyBillCredit({
    expectedBillId: sourceBillId, sourceItemId, direction, amount, reason: '核对后调整', idempotencyKey: randomUUID(),
  }, admin);
  const nextBill = () => db.agentMonthlyBill.findUniqueOrThrow({ where: { id: nextBillId },
    select: { memberSubtotal: true, adjustmentAmount: true, totalAmount: true, adjustments: { select: { amount: true }, orderBy: { createdAt: 'asc' } } } });

  it('allocates a surcharge on a confirmed source into the next DRAFT bill as a positive adjustment', async () => {
    expect(initialSurcharge).toMatchObject({ requestedAmount: '15.00', allocatedBillIds: [nextBillId] });
    const bill = await nextBill();
    expect([bill.memberSubtotal, bill.adjustmentAmount, bill.totalAmount].map((value) => value.toFixed(2))).toEqual(['0.00', '15.00', '15.00']);
  });

  it('lets a later credit use the surcharge, but never past a zero net for the source order', async () => {
    await expect(request('CREDIT', '115.00')).resolves.toMatchObject({ requestedAmount: '-115.00' });
    const bill = await nextBill();
    // 本月只有补收的 15 元额度可抵扣，剩余 100 元抵扣留待以后的账单。
    expect(bill.adjustments.map((row) => row.amount.toFixed(2))).toEqual(['15.00', '-15.00']);
    expect(bill.totalAmount.toFixed(2)).toBe('0.00');
    await expect(request('CREDIT', '0.01')).rejects.toThrow('累计抵扣不能超过来源工单的结算金额（含已补收）');
  });

  it('rejects an allocation whose direction differs from its credit at the database', async () => {
    const surcharge = await db.agentMonthlyBillCredit.findFirstOrThrow({ where: { sourceItemId, requestedAmount: { gt: 0 } }, select: { id: true } });
    await expect(db.agentMonthlyBillAdjustment.create({ data: { billId: nextBillId, creditId: surcharge.id, amount: '-1.00' } }))
      .rejects.toThrow(/same direction|Credit allocation/);
  });

  it('确认后录入的补收，之后没有新工单也能出账并确认；只有抵扣时不出账', async () => {
    const [account, creditOnly] = [`${prefix}_no_orders`, `${prefix}_credit_only`];
    const sourceItems = new Map<string, { billId: string; sourceItemId: string }>();
    const date = new Date('1985-01-15T04:00:00Z');
    for (const id of [account, creditOnly]) {
      await db.user.create({ data: { id, username: id, displayName: '没有新工单', password: 'not-a-login-hash', role: Role.SALES } });
      await db.order.create({ data: {
        orderNo: id, customName: '最后一单', submitterId: id, createdById: adminId, submitterRole: 'SALES',
        settlementType: 'EXTERNAL_SALES', billingMode: 'CHARGE', status: 'SETTLED', pricingStatus: 'ADMIN_CONFIRMED',
        pricingConfirmedAt: date, pricingConfirmedById: adminId, priceRevision: 1, processingAmount: '100', totalAmount: '100',
        confirmedFee: '100', settledFee: '100', shippedAt: date, settledAt: date, settlementContractVersion: 2,
      } });
    }
    const generate = async (period: string, id: string) =>
      (await generateAgentMonthlyBillsForPeriod(period, admin)).generated.find((bill) => bill.agentUserId === id);
    const adjust = (id: string, direction: 'CREDIT' | 'SURCHARGE', amount: string) => createAgentMonthlyBillCredit({
      expectedBillId: sourceItems.get(id)!.billId, sourceItemId: sourceItems.get(id)!.sourceItemId, direction, amount, reason: '核对后调整', idempotencyKey: randomUUID() }, admin);
    await generate('1985-01', account);
    for (const id of [account, creditOnly]) {
      const bill = await db.agentMonthlyBill.findFirstOrThrow({ where: { agentUserId: id }, select: { id: true } });
      await confirmCurrentBill(bill.id, admin);
      sourceItems.set(id, { billId: bill.id, sourceItemId: (await db.agentMonthlyBillItem.findFirstOrThrow({ where: { billId: bill.id } })).id });
    }
    await adjust(account, 'SURCHARGE', '30.00');
    await adjust(account, 'CREDIT', '10.00');
    await adjust(creditOnly, 'CREDIT', '10.00');

    const march = await generate('1985-03', account);
    expect(march).toMatchObject({ created: true, orderCount: 0, memberSubtotal: '0.00', adjustmentAmount: '20.00', totalAmount: '20.00' });
    expect(await db.agentMonthlyBill.count({ where: { agentUserId: creditOnly } })).toBe(1);
    // 补收已在三月草稿中，重新生成更早或更晚的月份都不再新建账单。
    expect(await generate('1985-02', account)).toBeUndefined();
    expect(await generate('1985-04', account)).toBeUndefined();
    expect(await generate('1985-03', account)).toMatchObject({ created: false, totalAmount: '20.00' });

    await expect(confirmCurrentBill(march!.billId, admin)).resolves.toMatchObject({ status: 'CONFIRMED', totalAmount: '20.00' });
    await expect(markAgentMonthlyBillPaid({ billId: march!.billId, idempotencyKey: randomUUID() }, admin)).resolves.toMatchObject({ status: 'PAID', amount: '20.00' });
    expect(await generate('1985-05', account)).toBeUndefined();
  });

  it('较早月份还有工单没有出账时，不为之后没有工单的月份建立只有补收的账单', async () => {
    const account = `${prefix}_earlier_orders`;
    await db.user.create({ data: { id: account, username: account, displayName: '先生成后月', password: 'not-a-login-hash', role: Role.SALES } });
    for (const period of ['1984-01', '1984-02']) {
      const date = new Date(`${period}-15T04:00:00Z`);
      await db.order.create({ data: {
        orderNo: `${account}-${period}`, customName: '乱序生成', submitterId: account, createdById: adminId, submitterRole: 'SALES',
        settlementType: 'EXTERNAL_SALES', billingMode: 'CHARGE', status: 'SETTLED', pricingStatus: 'ADMIN_CONFIRMED',
        pricingConfirmedAt: date, pricingConfirmedById: adminId, priceRevision: 1, processingAmount: '100', totalAmount: '100',
        confirmedFee: '100', settledFee: '100', shippedAt: date, settledAt: date, settlementContractVersion: 2,
      } });
    }
    const generate = async (period: string) =>
      (await generateAgentMonthlyBillsForPeriod(period, admin)).generated.find((bill) => bill.agentUserId === account);
    const january = await generate('1984-01');
    await confirmCurrentBill(january!.billId, admin);
    const item = await db.agentMonthlyBillItem.findFirstOrThrow({ where: { billId: january!.billId } });
    await createAgentMonthlyBillCredit({ expectedBillId: january!.billId, sourceItemId: item.id, direction: 'SURCHARGE', amount: '6.20',
      reason: '漏收', idempotencyKey: randomUUID() }, admin);

    expect(await generate('1984-03')).toBeUndefined();
    expect(await generate('1984-02')).toMatchObject({ orderCount: 1, totalAmount: '106.20' });
    expect(await generate('1984-03')).toBeUndefined();
    expect(await db.agentMonthlyBill.count({ where: { agentUserId: account } })).toBe(2);
  });

  it('没有工单的账单只计入来源之后没有待出账工单的补收，与生成顺序无关', async () => {
    const account = `${prefix}_two_sources`;
    await db.user.create({ data: { id: account, username: account, displayName: '两笔补收', password: 'not-a-login-hash', role: Role.SALES } });
    for (const period of ['1983-01', '1983-02', '1983-03']) {
      const date = new Date(`${period}-15T04:00:00Z`);
      await db.order.create({ data: {
        orderNo: `${account}-${period}`, customName: '两笔补收', submitterId: account, createdById: adminId, submitterRole: 'SALES',
        settlementType: 'EXTERNAL_SALES', billingMode: 'CHARGE', status: 'SETTLED', pricingStatus: 'ADMIN_CONFIRMED',
        pricingConfirmedAt: date, pricingConfirmedById: adminId, priceRevision: 1, processingAmount: '100', totalAmount: '100',
        confirmedFee: '100', settledFee: '100', shippedAt: date, settledAt: date, settlementContractVersion: 2,
      } });
    }
    const generate = async (period: string) =>
      (await generateAgentMonthlyBillsForPeriod(period, admin)).generated.find((bill) => bill.agentUserId === account);
    // 两个月都确认之后才录入补收，二月一直没有生成账单。
    const bills = [await generate('1983-01'), await generate('1983-03')].map((bill) => bill!.billId);
    for (const billId of bills) await confirmCurrentBill(billId, admin);
    for (const [index, amount] of ['11.10', '2.22'].entries()) {
      const item = await db.agentMonthlyBillItem.findFirstOrThrow({ where: { billId: bills[index]! } });
      await createAgentMonthlyBillCredit({ expectedBillId: bills[index]!, sourceItemId: item.id, direction: 'SURCHARGE', amount,
        reason: '漏收', idempotencyKey: randomUUID() }, admin);
    }
    const april = await generate('1983-04');
    expect(april).toMatchObject({ orderCount: 0, totalAmount: '2.22' });
    // 一月的补收在等二月出账，不算计入中断，同一工单可以继续录入。
    const source = await db.agentMonthlyBillItem.findFirstOrThrow({ where: { billId: bills[0]! } });
    await createAgentMonthlyBillCredit({ expectedBillId: bills[0]!, sourceItemId: source.id, direction: 'SURCHARGE', amount: '0.03',
      reason: '再次漏收', idempotencyKey: randomUUID() }, admin);
    expect((await confirmCurrentBill(april!.billId, admin)).totalAmount).toBe('2.22');
    expect(await generate('1983-02')).toMatchObject({ orderCount: 1, totalAmount: '111.13' });
  });

  it('补收已保存、尚未计入已有的后月草稿时生成较早月份，不另建账单，也不留下空账单', async () => {
    const account = `${prefix}_saved_only`;
    await db.user.create({ data: { id: account, username: account, displayName: '计入前生成', password: 'not-a-login-hash', role: Role.SALES } });
    const date = new Date('1982-01-15T04:00:00Z');
    await db.order.create({ data: {
      orderNo: account, customName: '计入前生成', submitterId: account, createdById: adminId, submitterRole: 'SALES',
      settlementType: 'EXTERNAL_SALES', billingMode: 'CHARGE', status: 'SETTLED', pricingStatus: 'ADMIN_CONFIRMED',
      pricingConfirmedAt: date, pricingConfirmedById: adminId, priceRevision: 1, processingAmount: '100', totalAmount: '100',
      confirmedFee: '100', settledFee: '100', shippedAt: date, settledAt: date, settlementContractVersion: 2,
    } });
    const generate = async (period: string) =>
      (await generateAgentMonthlyBillsForPeriod(period, admin)).generated.find((bill) => bill.agentUserId === account);
    const january = await generate('1982-01');
    await confirmCurrentBill(january!.billId, admin);
    const item = await db.agentMonthlyBillItem.findFirstOrThrow({ where: { billId: january!.billId } });
    await createAgentMonthlyBillCredit({ expectedBillId: january!.billId, sourceItemId: item.id, direction: 'SURCHARGE', amount: '3.21',
      reason: '漏收', idempotencyKey: randomUUID() }, admin);
    expect(await generate('1982-03')).toMatchObject({ totalAmount: '3.21' });
    // 录入分两步：记录先保存，再计入草稿。这里停在两步之间。
    await db.agentMonthlyBillCredit.create({ data: { sourceItemId: item.id, requestedAmount: '4.56', reason: '又漏收', idempotencyKey: randomUUID(), createdById: adminId } });
    expect(await generate('1982-02')).toBeUndefined();
    expect(await generate('1982-03')).toMatchObject({ totalAmount: '7.77' });
    expect(await db.agentMonthlyBill.count({ where: { agentUserId: account } })).toBe(2);
  });

  it('moves provisional adjustments to the first eligible draft if it is generated later, then freezes only the corrected figures', async () => {
    const account = `${prefix}_out_of_order`;
    await db.user.create({ data: { id: account, username: account, displayName: '乱序账期', password: 'not-a-login-hash', role: Role.SALES } });
    for (const period of ['1986-01', '1986-02', '1986-03']) {
      const date = new Date(`${period}-15T04:00:00Z`);
      await db.order.create({ data: {
        orderNo: `${prefix}-${period}`, customName: '跨月调整', submitterId: account, createdById: adminId, submitterRole: 'SALES',
        settlementType: 'EXTERNAL_SALES', billingMode: 'CHARGE', status: 'SETTLED', pricingStatus: 'ADMIN_CONFIRMED',
        pricingConfirmedAt: date, pricingConfirmedById: adminId, priceRevision: 1, processingAmount: '100', totalAmount: '100',
        confirmedFee: '100', settledFee: '100', shippedAt: date, settledAt: date, settlementContractVersion: 2,
      } });
    }
    async function generate(period: string) {
      const result = await generateAgentMonthlyBillsForPeriod(period, admin);
      return result.generated.find(bill => bill.agentUserId === account)!;
    }
    const january = await generate('1986-01');
    await confirmCurrentBill(january.billId, admin);
    const item = await db.agentMonthlyBillItem.findFirstOrThrow({ where: { billId: january.billId } });
    for (const [direction, amount] of [['SURCHARGE', '30.00'], ['CREDIT', '10.00']] as const) {
      await createAgentMonthlyBillCredit({ expectedBillId: january.billId, sourceItemId: item.id, direction, amount,
        reason: '跨月调整', idempotencyKey: randomUUID() }, admin);
    }
    const march = await generate('1986-03');
    expect(march.totalAmount).toBe('120.00');
    const february = await generate('1986-02');
    expect(february.totalAmount).toBe('120.00');
    expect((await confirmCurrentBill(february.billId, admin)).totalAmount).toBe('120.00');
    expect((await generate('1986-03')).totalAmount).toBe('100.00');
    const bills = await db.agentMonthlyBill.findMany({ where: { agentUserId: account }, orderBy: { period: 'asc' },
      select: { status: true, totalAmount: true, adjustments: { select: { amount: true }, orderBy: { amount: 'asc' } } } });
    expect(bills.map(bill => [bill.status, bill.totalAmount.toFixed(2), bill.adjustments.map(row => row.amount.toFixed(2))])).toEqual([
      ['CONFIRMED', '100.00', []], ['CONFIRMED', '120.00', ['-10.00', '30.00']], ['DRAFT', '100.00', []],
    ]);
  });
});

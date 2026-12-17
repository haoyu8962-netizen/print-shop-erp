import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { Role } from '@/generated/prisma/enums';
import { db } from '@/lib/db';
import { correctSettledOrder } from '@/lib/order/settled-correction';
import { confirmAgentMonthlyBill, createAgentMonthlyBillCredit } from '../commands';
import { AgentMonthlyBillReviewRequiredError } from '../errors';
import { confirmCurrentBill, readReviewToken } from './confirm-current-bill';

vi.mock('server-only', () => ({}));

// 管理员核对后、确认前账单内容变化时不得按新内容直接确认。写入真实数据，只在一次性库上运行。
const url = process.env.DATABASE_URL;
const disposable = Boolean(url && /(?:^|_)(?:e2e|test|ci)(?:_|$)/.test(new URL(url).pathname.slice(1)));
const postgres = disposable ? describe : describe.skip;

const prefix = `bill_review_${randomUUID().replaceAll('-', '').slice(0, 16)}`;
const admin = { id: `${prefix}_admin`, role: Role.ADMIN };

async function settledOrder(agentUserId: string, period: string, suffix: string) {
  const settledAt = new Date(`${period}-10T04:00:00.000Z`);
  return db.order.create({ data: {
    orderNo: `${agentUserId}-${period}-${suffix}`, customName: '核对确认', submitterId: agentUserId, createdById: admin.id, submitterRole: 'SALES',
    settlementType: 'EXTERNAL_SALES', billingMode: 'CHARGE', status: 'SETTLED',
    priceRevision: 1, pricingStatus: 'ADMIN_CONFIRMED', pricingConfirmedAt: settledAt, pricingConfirmedById: admin.id,
    processingAmount: '50.00', totalAmount: '50.00', confirmedFee: '50.00',
    settledFee: '50.00', settledAt, settlementContractVersion: 2, shippedAt: settledAt,
  }, select: { id: true } });
}

/** 一张已归集两张工单、合计 100 元的草稿，以及核对该草稿时的标识。 */
async function reviewedDraft(name: string, period = '2001-03') {
  const agentUserId = `${prefix}_${name}`;
  await db.user.create({ data: { id: agentUserId, username: agentUserId, displayName: '核对确认销售', password: 'not-a-login-hash', role: Role.SALES } });
  const orders = [await settledOrder(agentUserId, period, 'a'), await settledOrder(agentUserId, period, 'b')];
  const billId = (await db.agentMonthlyBill.create({ data: {
    agentUserId, period, agentUsernameSnapshot: agentUserId, agentDisplayNameSnapshot: '核对确认销售',
  }, select: { id: true } })).id;
  // 首次确认只归集工单，留下草稿供核对。
  await expect(confirmAgentMonthlyBill(billId, admin, randomUUID(), await readReviewToken(billId)))
    .rejects.toBeInstanceOf(AgentMonthlyBillReviewRequiredError);
  return { agentUserId, billId, orders, period, token: await readReviewToken(billId) };
}

async function correct(orderId: string, amount: string) {
  const { revision } = await db.order.findUniqueOrThrow({ where: { id: orderId }, select: { revision: true } });
  return correctSettledOrder({ orderId, expectedRevision: revision, amount, reason: '核对更正', idempotencyKey: randomUUID() }, admin);
}

async function readBill(billId: string) {
  const bill = await db.agentMonthlyBill.findUniqueOrThrow({ where: { id: billId },
    select: { status: true, totalAmount: true, receipt: { select: { amount: true } }, _count: { select: { items: true } } } });
  return { status: bill.status, total: bill.totalAmount.toFixed(2), orders: bill._count.items, receipt: bill.receipt?.amount.toFixed(2) ?? null };
}

// 确认要等全库唯一的结算截止锁，同时运行的其他账单套件会让这里排队。
postgres.sequential('确认账单与核对内容一致', { timeout: 60_000 }, () => {
  beforeAll(async () => {
    await db.user.create({ data: { id: admin.id, username: admin.id, displayName: '核对确认管理员', password: 'not-a-login-hash', role: Role.ADMIN } });
  });

  it('内容未变时按核对金额确认，同一内容重复提交返回原结果', async () => {
    const { billId, token } = await reviewedDraft('same');
    const first = await confirmAgentMonthlyBill(billId, admin, randomUUID(), token);
    expect(first).toMatchObject({ status: 'CONFIRMED', totalAmount: '100.00' });
    await expect(confirmAgentMonthlyBill(billId, admin, randomUUID(), token)).resolves.toEqual(first);
  });

  it('更正后先要求核对，再按新金额确认；旧页面不会把它当作自己确认的结果', async () => {
    const { billId, orders, token } = await reviewedDraft('corrected');
    await correct(orders[0]!.id, '20.00');
    await expect(confirmAgentMonthlyBill(billId, admin, randomUUID(), token)).rejects.toThrow('当前整单金额 ¥ 120.00，请核对后再次确认');
    expect(await readBill(billId)).toEqual({ status: 'DRAFT', total: '120.00', orders: 2, receipt: null });

    await confirmAgentMonthlyBill(billId, admin, randomUUID(), await readReviewToken(billId));
    expect(await readBill(billId)).toEqual({ status: 'CONFIRMED', total: '120.00', orders: 2, receipt: null });
    await expect(confirmAgentMonthlyBill(billId, admin, randomUUID(), token)).rejects.toThrow('账单已确认，内容与当前页面不同，请刷新页面核对');
  });

  it('合计相同但工单明细变化时同样要求核对', async () => {
    const { billId, orders, token } = await reviewedDraft('members');
    await correct(orders[0]!.id, '20.00');
    await correct(orders[1]!.id, '20.00');
    await correct(orders[0]!.id, '-20.00');
    await correct(orders[1]!.id, '-20.00');
    expect((await readBill(billId)).total).toBe('100.00');
    await expect(confirmAgentMonthlyBill(billId, admin, randomUUID(), token)).rejects.toBeInstanceOf(AgentMonthlyBillReviewRequiredError);
  });

  it('草稿生成后又结算的工单先保存进草稿，核对后才能确认', async () => {
    const { agentUserId, billId, period, token } = await reviewedDraft('late');
    await settledOrder(agentUserId, period, 'c');
    expect(await readBill(billId)).toMatchObject({ total: '100.00', orders: 2 });
    await expect(confirmAgentMonthlyBill(billId, admin, randomUUID(), token)).rejects.toThrow('当前整单金额 ¥ 150.00');
    expect(await readBill(billId)).toEqual({ status: 'DRAFT', total: '150.00', orders: 3, receipt: null });
    await confirmAgentMonthlyBill(billId, admin, randomUUID(), await readReviewToken(billId));
    expect(await readBill(billId)).toMatchObject({ status: 'CONFIRMED', total: '150.00' });
  });

  it('上期抵扣使本期为零时不自动结清，核对零元后才结清', async () => {
    const { agentUserId, billId, token } = await reviewedDraft('credit');
    await settledOrder(agentUserId, '2001-02', 'source-a');
    await settledOrder(agentUserId, '2001-02', 'source-b');
    const source = (await db.agentMonthlyBill.create({ data: {
      agentUserId, period: '2001-02', agentUsernameSnapshot: agentUserId, agentDisplayNameSnapshot: '核对确认销售',
    }, select: { id: true } })).id;
    await confirmCurrentBill(source, admin);
    const items = await db.agentMonthlyBillItem.findMany({ where: { billId: source }, select: { id: true } });
    expect(items).toHaveLength(2);
    for (const item of items) await createAgentMonthlyBillCredit({ expectedBillId: source, sourceItemId: item.id, direction: 'CREDIT',
      amount: '50.00', reason: '质量调整', idempotencyKey: randomUUID() }, admin);

    await expect(confirmAgentMonthlyBill(billId, admin, randomUUID(), token)).rejects.toThrow('当前整单金额 ¥ 0.00');
    expect(await readBill(billId)).toEqual({ status: 'DRAFT', total: '0.00', orders: 2, receipt: null });
    await confirmAgentMonthlyBill(billId, admin, randomUUID(), await readReviewToken(billId));
    expect(await readBill(billId)).toEqual({ status: 'PAID', total: '0.00', orders: 2, receipt: '0.00' });
  });

  it('确认与更正同时提交时，只可能按核对过的金额确认', async () => {
    for (let round = 0; round < 3; round += 1) {
      const { billId, orders, token } = await reviewedDraft(`race${round}`);
      const [confirmed, corrected] = await Promise.allSettled([
        confirmAgentMonthlyBill(billId, admin, randomUUID(), token), correct(orders[0]!.id, '20.00'),
      ]);
      const bill = await readBill(billId);
      if (confirmed.status === 'fulfilled') {
        expect(corrected.status).toBe('rejected');
        expect(bill).toMatchObject({ status: 'CONFIRMED', total: '100.00' });
      } else {
        expect(confirmed.reason).toBeInstanceOf(AgentMonthlyBillReviewRequiredError);
        expect(corrected.status).toBe('fulfilled');
        expect(bill).toMatchObject({ status: 'DRAFT', total: '120.00' });
      }
    }
  });
});

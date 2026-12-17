import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { Role } from '@/generated/prisma/enums';
import { db } from '@/lib/db';
import { correctSettledOrder } from '@/lib/order/settled-correction';
import { confirmAgentMonthlyBill } from '../commands';
import { generateAgentMonthlyBillsForPeriod } from '../generation';
import { readReviewToken } from './confirm-current-bill';

vi.mock('server-only', () => ({}));

// 单张工单金额都合法，同一销售当月合计仍可能超出账单金额列。写入真实数据，只在一次性库上运行。
const url = process.env.DATABASE_URL;
const disposable = Boolean(url && /(?:^|_)(?:e2e|test|ci)(?:_|$)/.test(new URL(url).pathname.slice(1)));
const postgres = disposable ? describe : describe.skip;

const prefix = `bill_subtotal_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
const admin = { id: `${prefix}_admin`, role: Role.ADMIN };

async function createSales(name: string) {
  const id = `${prefix}_${name}`;
  await db.user.create({ data: { id, username: id, displayName: `合计上限${name}`, password: 'not-a-login-hash', role: Role.SALES } });
  return id;
}

async function settledOrder(agentUserId: string, period: string, amount: string) {
  const settledAt = new Date(`${period}-10T04:00:00.000Z`);
  return db.order.create({ data: {
    orderNo: `${prefix}-${randomUUID().slice(0, 8)}`, customName: '合计上限', submitterId: agentUserId, createdById: admin.id, submitterRole: 'SALES',
    settlementType: 'EXTERNAL_SALES', billingMode: 'CHARGE', status: 'SETTLED',
    priceRevision: 1, pricingStatus: 'ADMIN_CONFIRMED', pricingConfirmedAt: settledAt, pricingConfirmedById: admin.id,
    processingAmount: amount, totalAmount: amount, confirmedFee: amount,
    settledFee: amount, settledAt, settlementContractVersion: 2, shippedAt: settledAt,
  }, select: { id: true, revision: true } });
}

async function readBill(agentUserId: string, period: string) {
  const bill = await db.agentMonthlyBill.findUnique({ where: { agentUserId_period: { agentUserId, period } },
    select: { status: true, memberSubtotal: true, totalAmount: true, _count: { select: { items: true } } } });
  return bill && { status: bill.status, subtotal: bill.memberSubtotal.toFixed(2), total: bill.totalAmount.toFixed(2), orders: bill._count.items };
}

// 生成与确认都要等全库唯一的结算截止锁，同时运行的其他账单套件会让这里排队。
postgres.sequential('销售当月工单合计的金额上限', { timeout: 60_000 }, () => {
  beforeAll(async () => {
    await db.user.create({ data: { id: admin.id, username: admin.id, displayName: '合计上限管理员', password: 'not-a-login-hash', role: Role.ADMIN } });
  });

  it('一位销售合计超限时单独报告，其他销售照常出账', async () => {
    const period = '1987-04';
    const over = await createSales('甲');
    const normal = await createSales('乙');
    const edge = await createSales('丙');
    await settledOrder(over, period, '5000000000.00');
    await settledOrder(over, period, '5000000000.00');
    await settledOrder(normal, period, '10.00');
    await settledOrder(edge, period, '5000000000.00');
    await settledOrder(edge, period, '4999999999.99');

    const result = await generateAgentMonthlyBillsForPeriod(period, admin);
    expect(result.errors.filter((error) => error.agentUserId.startsWith(prefix))).toEqual([{
      agentUserId: over,
      message: '销售 合计上限甲：工单合计 ¥ 10,000,000,000.00 超出账单金额上限 ¥ 9,999,999,999.99，请核对工单结算金额',
    }]);
    expect(await readBill(over, period)).toBeNull();
    expect(await readBill(normal, period)).toEqual({ status: 'DRAFT', subtotal: '10.00', total: '10.00', orders: 1 });
    expect(await readBill(edge, period)).toEqual({ status: 'DRAFT', subtotal: '9999999999.99', total: '9999999999.99', orders: 2 });
  });

  it('已有草稿在合计超限后保持原样，重新生成、确认和结算更正都给出原因', async () => {
    const period = '1987-05';
    const agent = await createSales('丁');
    const first = await settledOrder(agent, period, '5000000000.00');
    await generateAgentMonthlyBillsForPeriod(period, admin);
    const original = { status: 'DRAFT', subtotal: '5000000000.00', total: '5000000000.00', orders: 1 };
    expect(await readBill(agent, period)).toEqual(original);

    const second = await settledOrder(agent, period, '5000000000.00');
    const again = await generateAgentMonthlyBillsForPeriod(period, admin);
    expect(again.errors).toContainEqual({ agentUserId: agent, message: expect.stringContaining('超出账单金额上限') });
    expect(again.generated.some((bill) => bill.agentUserId === agent)).toBe(false);
    expect(await readBill(agent, period)).toEqual(original);

    const { id } = await db.agentMonthlyBill.findUniqueOrThrow({ where: { agentUserId_period: { agentUserId: agent, period } }, select: { id: true } });
    await expect(confirmAgentMonthlyBill(id, admin, randomUUID(), await readReviewToken(id))).rejects.toThrow('超出账单金额上限');
    expect(await readBill(agent, period)).toEqual(original);

    // 金额降到上限以内后可以入账；此后的更正再次超限时整笔不保存。
    await db.order.update({ where: { id: second.id }, data: { processingAmount: '4999999999.00', totalAmount: '4999999999.00', confirmedFee: '4999999999.00', settledFee: '4999999999.00' } });
    await generateAgentMonthlyBillsForPeriod(period, admin);
    const full = { status: 'DRAFT', subtotal: '9999999999.00', total: '9999999999.00', orders: 2 };
    expect(await readBill(agent, period)).toEqual(full);
    await expect(correctSettledOrder({ orderId: first.id, expectedRevision: first.revision, amount: '1.00', reason: '少收运费', idempotencyKey: randomUUID() }, admin))
      .rejects.toThrow('工单合计 ¥ 10,000,000,000.00 超出账单金额上限 ¥ 9,999,999,999.99');
    expect(await readBill(agent, period)).toEqual(full);
    expect((await db.order.findUniqueOrThrow({ where: { id: first.id }, select: { settledFee: true } })).settledFee!.toFixed(2)).toBe('5000000000.00');
  });
});

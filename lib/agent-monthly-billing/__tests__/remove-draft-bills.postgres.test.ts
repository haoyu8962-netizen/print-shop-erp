import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { Role } from '@/generated/prisma/enums';
import { db } from '@/lib/db';
import { createAgentMonthlyBillCredit } from '../commands';
import { confirmCurrentBill } from './confirm-current-bill';
import { removeDraftBills } from './remove-draft-bills';

vi.mock('server-only', () => ({}));

// 多个账单套件共用同一测试库，清理不得影响其他套件留下的草稿。只在一次性库上运行。
const url = process.env.DATABASE_URL;
const disposable = Boolean(url && /(?:^|_)(?:e2e|test|ci)(?:_|$)/.test(new URL(url).pathname.slice(1)));
const postgres = disposable ? describe : describe.skip;

const prefix = `bill_cleanup_${randomUUID().replaceAll('-', '').slice(0, 16)}`;
const admin = { id: `${prefix}_admin`, role: Role.ADMIN };

/** 上月已确认并补收 10 元；本月草稿含一张 20 元工单和这笔补收。 */
async function draftWithAdjustment(name: string) {
  const agentUserId = `${prefix}_${name}`;
  await db.user.create({ data: { id: agentUserId, username: agentUserId, displayName: '清理测试销售', password: 'not-a-login-hash', role: Role.SALES } });
  const createBill = async (period: string, amount: string) => {
    const settledAt = new Date(`${period}-10T04:00:00.000Z`);
    const order = await db.order.create({ data: {
      orderNo: `${agentUserId}-${period}`, customName: '草稿清理', submitterId: agentUserId, createdById: admin.id, submitterRole: 'SALES',
      settlementType: 'EXTERNAL_SALES', billingMode: 'CHARGE', status: 'SETTLED',
      priceRevision: 1, pricingStatus: 'ADMIN_CONFIRMED', pricingConfirmedAt: settledAt, pricingConfirmedById: admin.id,
      processingAmount: amount, totalAmount: amount, confirmedFee: amount,
      settledFee: amount, settledAt, settlementContractVersion: 2, shippedAt: settledAt,
    } });
    const bill = await db.agentMonthlyBill.create({ data: {
      agentUserId, period, agentUsernameSnapshot: agentUserId, agentDisplayNameSnapshot: '清理测试销售', memberSubtotal: amount, totalAmount: amount,
    }, select: { id: true } });
    await db.agentMonthlyBillItem.create({ data: {
      billId: bill.id, orderId: order.id, orderNoSnapshot: order.orderNo, workOrderVersionSnapshot: order.workOrderVersion,
      orderStatusSnapshot: 'SETTLED', settledFeeSnapshot: amount, settledAtSnapshot: settledAt,
    } });
    return bill.id;
  };
  const confirmedId = await createBill('1987-07', '100.00');
  await confirmCurrentBill(confirmedId, admin);
  const draftId = await createBill('1987-08', '20.00');
  const source = await db.agentMonthlyBillItem.findFirstOrThrow({ where: { billId: confirmedId }, select: { id: true } });
  await createAgentMonthlyBillCredit({ expectedBillId: confirmedId, sourceItemId: source.id, direction: 'SURCHARGE', amount: '10.00', reason: '草稿清理', idempotencyKey: randomUUID() }, admin);
  const facts = async () => ({
    bills: await db.agentMonthlyBill.count({ where: { id: draftId } }),
    items: await db.agentMonthlyBillItem.count({ where: { billId: draftId } }),
    adjustments: await db.agentMonthlyBillAdjustment.count({ where: { billId: draftId } }),
  });
  return { agentUserId, confirmedId, draftId, facts };
}

const COMPLETE = { bills: 1, items: 1, adjustments: 1 };

postgres.sequential('测试草稿账单的清理范围', { timeout: 60_000 }, () => {
  let other: Awaited<ReturnType<typeof draftWithAdjustment>>;
  beforeAll(async () => {
    await db.user.create({ data: { id: admin.id, username: admin.id, displayName: '清理测试管理员', password: 'not-a-login-hash', role: Role.ADMIN } });
    other = await draftWithAdjustment('other');
  }, 60_000);

  it('准备阶段没有取得账单编号时，不删除同库任何草稿、明细或分摊', async () => {
    await removeDraftBills(`${prefix}_interrupted`, [undefined]);
    await removeDraftBills(`${prefix}_interrupted`, []);
    expect(await other.facts()).toEqual(COMPLETE);
  });

  it('不属于本测试销售的草稿不删除，并报告清理不完整', async () => {
    await expect(removeDraftBills(`${prefix}_interrupted`, [other.draftId])).rejects.toThrow('应删除 1 张，实际 0 张');
    expect(await other.facts()).toEqual(COMPLETE);
  });

  it('只删除本测试的草稿；混入已确认账单时整体不删除并报告', async () => {
    const own = await draftWithAdjustment('own');
    await expect(removeDraftBills(own.agentUserId, [own.draftId, own.confirmedId])).rejects.toThrow('应删除 2 张，实际 1 张');
    expect(await own.facts()).toEqual(COMPLETE);
    await removeDraftBills(own.agentUserId, [own.draftId]);
    expect(await own.facts()).toEqual({ bills: 0, items: 0, adjustments: 0 });
    expect(await other.facts()).toEqual(COMPLETE);
  });
});

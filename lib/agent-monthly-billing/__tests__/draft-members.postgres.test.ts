import { randomUUID } from 'node:crypto';
import { expect, vi } from 'vitest';
import { postgres } from '@/tests/regression/isolated-postgres';
import { Prisma } from '@/generated/prisma/client';
import { lockSettlementCutoffExclusive } from '@/lib/finance/settlement-cutoff-lock';
import { lockAgentBill, lockAgentPeriod } from '../locks';
import { prepareDraftBatch, replaceDraftMembers, type DraftMember } from '../draft-members';
import { agentBillReviewToken, readAgentBillReviewToken } from '../review-token';

vi.mock('server-only', () => ({}));

const period = '2003-07';
const settledAt = new Date('2003-07-12T02:00:00Z');

async function fixture(tx: Prisma.TransactionClient) {
  const agentUserId = `member_${randomUUID()}`;
  await lockSettlementCutoffExclusive(tx);
  await lockAgentPeriod(tx, agentUserId, period);
  await tx.user.create({ data: {
    id: agentUserId, username: agentUserId, displayName: '月账核对销售', role: 'SALES', password: 'not-a-login-hash',
  } });
  const bill = await tx.agentMonthlyBill.create({ data: {
    agentUserId, period, agentUsernameSnapshot: agentUserId, agentDisplayNameSnapshot: '月账核对销售',
  } });
  await lockAgentBill(tx, bill.id);
  const order = await tx.order.create({ data: {
    orderNo: `TEST-${agentUserId}`, customName: '包装', customerRef: '历史名称', submitterId: agentUserId,
    createdById: agentUserId, submitterRole: 'SALES', settlementType: 'EXTERNAL_SALES',
    billingMode: 'CHARGE', status: 'SETTLED', pricingStatus: 'ADMIN_CONFIRMED', priceRevision: 1,
    pricingConfirmedAt: settledAt, pricingConfirmedById: agentUserId, shippedAt: settledAt,
    processingAmount: '105.01', totalAmount: '105.01', confirmedFee: '105.01',
    settledFee: '105.01', settledAt, settlementContractVersion: 2,
  } });
  return { input: { billId: bill.id, agentUserId, period }, order };
}

postgres('新建、修改和再次刷新草稿使用同一份结算依据，保留明细编号及历史名称', async () => {
  const { db } = await import('@/lib/db');
  const { synchronizeDraftBillInTx } = await import('../generation');
  const rollback = new Error('撤销本次验证数据');
  await expect(db.$transaction(async tx => {
    const { input, order } = await fixture(tx);
    const where = { orderId: order.id };
    const first = await synchronizeDraftBillInTx(tx, input);
    expect(first).toMatchObject({ orderCount: 1, totalAmount: '105.01' });
    const item = await tx.agentMonthlyBillItem.findUniqueOrThrow({ where });
    expect(item.customerRefSnapshot).toBe('历史名称');
    expect(item.settlementDetailSnapshot).toMatchObject({ processingAmount: '105.01', orderName: '包装' });
    // 原草稿缺少明细时应修复该行，保持工单与账单归属。
    await tx.agentMonthlyBillItem.update({ where, data: { settlementDetailSnapshot: Prisma.DbNull } });
    await synchronizeDraftBillInTx(tx, input);
    expect(await tx.agentMonthlyBillItem.findUniqueOrThrow({ where })).toMatchObject({
      id: item.id, billId: input.billId, settlementDetailSnapshot: item.settlementDetailSnapshot,
    });
    await tx.agentMonthlyBillItem.update({ where, data: { updatedAt: settledAt } });
    await synchronizeDraftBillInTx(tx, input);
    expect((await tx.agentMonthlyBillItem.findUniqueOrThrow({ where })).updatedAt).toEqual(settledAt);
    throw rollback;
  })).rejects.toBe(rollback);
});

postgres('跨批次读取的确认依据和完整草稿一致，末批明细变化需要重新确认', async () => {
  const { db } = await import('@/lib/db');
  const { synchronizeDraftBillInTx } = await import('../generation');
  const rollback = new Error('撤销本次验证数据');
  await expect(db.$transaction(async tx => {
    const { input } = await fixture(tx);
    const { agentUserId, billId } = input;
    await tx.order.createMany({ data: Array.from({ length: 1_000 }, (_, index) => ({
      id: `z_${agentUserId}_${index}`, orderNo: `TEST-${agentUserId}-${index}`,
      customName: `包装 "${index}"`, submitterId: agentUserId, createdById: agentUserId, submitterRole: 'SALES' as const,
      settlementType: 'EXTERNAL_SALES' as const, billingMode: 'CHARGE' as const, status: 'SETTLED' as const,
      pricingStatus: 'ADMIN_CONFIRMED' as const, priceRevision: 1, pricingConfirmedAt: settledAt,
      pricingConfirmedById: agentUserId, shippedAt: settledAt,
      processingAmount: '1.01', totalAmount: '1.01', confirmedFee: '1.01',
      settledFee: '1.01', settledAt, settlementContractVersion: 2,
    })) });
    expect(await synchronizeDraftBillInTx(tx, input)).toMatchObject({ orderCount: 1_001, totalAmount: '1115.01' });
    const full = await tx.agentMonthlyBill.findUniqueOrThrow({
      where: { id: billId }, include: { adjustments: true, items: { orderBy: { orderId: 'desc' } } },
    });
    const expected = agentBillReviewToken(full);
    expect(await readAgentBillReviewToken(tx, billId)).toBe(expected);
    const orderId = full.items.map(item => item.orderId).sort().at(-1)!;
    await tx.agentMonthlyBillItem.update({ where: { orderId }, data: { settlementDetailSnapshot: Prisma.DbNull } });
    expect(await readAgentBillReviewToken(tx, billId)).not.toBe(expected);
    throw rollback;
  })).rejects.toBe(rollback);
});

postgres('金额与原单不符时数据库仍拒绝批量写入', async () => {
  const { db } = await import('@/lib/db');
  await expect(db.$transaction(async tx => {
    const { input, order } = await fixture(tx);
    const incorrect: DraftMember = {
      orderId: order.id, orderNoSnapshot: order.orderNo, workOrderVersionSnapshot: order.workOrderVersion,
      orderStatusSnapshot: order.status, customerRefSnapshot: order.customerRef, settledFeeSnapshot: '105.02',
      settlementDetailSnapshot: { schemaVersion: 1, orderName: '包装', processingAmount: '105.02', charges: [] },
      settledAtSnapshot: settledAt,
    };
    await replaceDraftMembers(tx, input.billId, [await prepareDraftBatch([incorrect])]);
    throw new Error('账单明细应被拒绝');
  })).rejects.toThrow(/does not match its settled order facts/);
});

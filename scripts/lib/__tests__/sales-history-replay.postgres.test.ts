import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import type { Prisma } from '@/generated/prisma/client';
import { db } from '@/lib/db';
import { parseSalesHistoryPreview } from '../sales-history-preview';
import { appendSalesHistoryOrders } from '../sales-history-replay';

vi.mock('server-only', () => ({}));
const url = process.env.DATABASE_URL;
const isolated = Boolean(url && url === process.env.E2E_DATABASE_URL && new URL(url).pathname.slice(1) === process.env.E2E_DATABASE_CONFIRM_DATABASE && /(?:^|_)e2e_/.test(new URL(url).pathname));
const postgres = isolated ? describe : describe.skip;

const source = { id: 'B001-S01-R1', channel: '大表哥', name: '测试订单', date: '2025-01-01', file: 'source.xlsx', sheet: 'Sheet1', row: 1,
  amount: '18.10' as string | null, components: ['10', '5', '1', '1', '1.10', null], quantity: '各100', g: 300, h: 300, styles: 3,
  process: '局部烫金', paper: '珠光纸', size: '大', pack: '10个装' };

class Rollback extends Error {}

/** 在事务内回放并读取结果，结束后全部撤销，不给其他套件留下已结算工单。 */
async function replay(input: unknown[]) {
  const digest = randomUUID().replaceAll('-', '').slice(0, 12);
  const read = (tx: Prisma.TransactionClient) => tx.order.findMany({
    where: { id: { startsWith: `history-${digest}-` } }, orderBy: { id: 'asc' },
    include: { items: true, customerCharges: { orderBy: { businessKey: 'asc' } } },
  });
  let orders: Awaited<ReturnType<typeof read>> = [];
  await db.$transaction(async (tx) => {
    const user = (kind: string, role: 'ADMIN' | 'SALES') => tx.user.create({ data: {
      username: `history-${kind}-${digest}`, displayName: '历史回放测试', role, password: 'not-a-login-hash' } });
    const [admin, sales] = [await user('admin', 'ADMIN'), await user('sales', 'SALES')];
    await appendSalesHistoryOrders(tx, { rows: parseSalesHistoryPreview(input), digest, submitterId: sales.id, adminId: admin.id });
    orders = await read(tx);
    throw new Rollback();
  }).catch((error: unknown) => { if (!(error instanceof Rollback)) throw error; });
  return orders;
}

postgres('历史回放写入工单', () => {
  it.each([
    { name: '总费用未填', amount: null, remark: '原总费用未填' },
    { name: '总费用低于加工费', amount: '15', remark: '原总费用 15.00' },
    { name: '总费用高于分项合计', amount: '20', remark: '原总费用 20.00' },
  ])('$name时与正常记录一起写入，并保持待核对草稿', async ({ amount, remark }) => {
    const [settled, draft] = await replay([source, { ...source, id: 'B001-S01-R2', row: 2, amount }]);
    expect(settled).toMatchObject({ status: 'SETTLED', pricingStatus: 'ADMIN_CONFIRMED' });
    expect([settled!.processingAmount, settled!.totalAmount, settled!.settledFee].map(String)).toEqual(['16', '18.1', '18.1']);
    expect(draft).toMatchObject({ status: 'DRAFT', pricingStatus: 'PENDING_ADMIN_CONFIRMATION', confirmedFee: null, settledFee: null, settledAt: null });
    expect([draft!.processingAmount, draft!.totalAmount].map(String)).toEqual(['16', '18.1']);
    expect(draft!.customerCharges.map((charge) => [charge.description, String(charge.amount), charge.status])).toEqual([['纸箱', '1', 'ESTIMATED'], ['快递', '1.1', 'ESTIMATED']]);
    expect(draft!.remark).toContain(remark);
    expect(draft!.remark).toContain('原分项依次为 10.00、5.00、1.00、1.00、1.10、未填，合计 18.10');
    expect(draft!.remark).toContain('待核对');
    expect(settled!.remark).not.toContain('待核对');
  });

  it('分项和总费用都未填时按零元草稿写入', async () => {
    const [draft] = await replay([{ ...source, amount: null, components: [null, null, null, null, null, null] }]);
    expect(draft).toMatchObject({ status: 'DRAFT', customerCharges: [] });
    expect(draft!.remark).toContain('原总费用未填');
    expect([draft!.processingAmount, draft!.totalAmount].map(String)).toEqual(['0', '0']);
  });
});

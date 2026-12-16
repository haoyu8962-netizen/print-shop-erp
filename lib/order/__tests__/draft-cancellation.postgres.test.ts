import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { Role } from '@/generated/prisma/enums';
import { db } from '@/lib/db';
import { cancelOrder, submitOrder } from '@/lib/order';
import { createExternalDraft, createFixtureUser, createSampleShipmentDraft, disposableDatabase, type FixtureActor } from './fixtures/external-order';

vi.mock('server-only', () => ({}));
vi.mock('@/lib/notification/dispatch', () => ({ dispatchNotification: vi.fn(), enqueueNotificationInTransaction: vi.fn() }));

const postgres = disposableDatabase ? describe : describe.skip;
const prefix = `draft_cancel_${randomUUID().replaceAll('-', '').slice(0, 16)}`;

postgres.sequential('未提交草稿直接取消 · 真实数据库', { timeout: 30_000 }, () => {
  let admin: FixtureActor;
  let sales: FixtureActor;

  beforeAll(async () => {
    admin = await createFixtureUser(`${prefix}_admin`, Role.ADMIN, '草稿取消管理员');
    sales = await createFixtureUser(`${prefix}_sales`, Role.SALES, '草稿取消销售');
  });

  const drafts = {
    普通: () => createExternalDraft(sales, { quantity: 1000, unitsPerBag: 10 }),
    寄样: () => createSampleShipmentDraft(sales),
    打样: () => createExternalDraft(sales, { purpose: 'PROOF', quantity: 1000, unitsPerBag: 1 }),
  };
  const facts = async (id: string) => {
    const order = await db.order.findUniqueOrThrow({ where: { id }, include: { logs: { where: { action: 'STATUS_CHANGE' } }, _count: { select: { pricingRevisions: true, customerCharges: true } } } });
    return { status: order.status, priceRevision: order.priceRevision, submittedAt: order.submittedAt, counts: order._count,
      logs: order.logs.map(log => ({ operatorId: log.operatorId, remark: log.remark, changedFields: log.changedFields })) };
  };

  for (const purpose of ['普通', '寄样', '打样'] as const) for (const role of ['销售本人', '管理员'] as const) {
    it(`${purpose}草稿可由${role}取消，保留原因且不生成报价`, async () => {
      const actor = role === '管理员' ? admin : sales;
      const id = await drafts[purpose]();
      expect(await facts(id)).toMatchObject({ status: 'DRAFT', priceRevision: 0, logs: [] });
      await cancelOrder(id, actor, '客户不再需要', new Date(), 0);
      expect(await facts(id)).toEqual({ status: 'CANCELLED', priceRevision: 0, submittedAt: null, counts: { pricingRevisions: 0, customerCharges: 0 },
        logs: [{ operatorId: actor.id, remark: '取消：客户不再需要', changedFields: { status: { before: 'DRAFT', after: 'CANCELLED' } } }] });
    });
  }

  it('其他销售不能取消；取消后不能再提交或再次取消', async () => {
    const other = await createFixtureUser(`${prefix}_other`, Role.SALES, '其他销售');
    const id = await drafts.普通();
    await expect(cancelOrder(id, other, '越权', new Date(), 0)).rejects.toThrow('只能取消自己创建的工单');
    expect((await facts(id)).status).toBe('DRAFT');
    await cancelOrder(id, sales, '客户不再需要', new Date(), 0);
    await expect(submitOrder(id, sales)).rejects.toThrow();
    await expect(cancelOrder(id, sales, '重复取消', new Date(), 0)).rejects.toThrow();
    expect((await facts(id)).logs).toHaveLength(1);
  });

  it('数据库仍拒绝没有报价的工单进入提交后的状态', async () => {
    for (const data of [{ status: 'PENDING_FACTORY' as const }, { status: 'CONFIRMED' as const }, { status: 'CANCELLED' as const, submittedAt: new Date() }]) {
      const id = await drafts.普通();
      await expect(db.order.update({ where: { id }, data })).rejects.toThrow('Order_priceRevision_check');
      expect((await facts(id)).status).toBe('DRAFT');
    }
  });
});

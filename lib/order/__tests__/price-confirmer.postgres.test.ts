import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { Role } from '@/generated/prisma/enums';
import { db } from '@/lib/db';
import { setOrderSfCollect } from '@/lib/order';
import { rejectFactoryOrder } from '../admin-workflow';
import { saveOrderManualCharge } from '../commercial-details';
import { createAdminPricedDraft, createExternalDraft, createFixtureUser, disposableDatabase, submitWithLatestQuote, type FixtureActor } from './fixtures/external-order';

vi.mock('server-only', () => ({}));
vi.mock('@/lib/notification/dispatch', () => ({ dispatchNotification: vi.fn(), enqueueNotificationInTransaction: vi.fn() }));

const postgres = disposableDatabase ? describe : describe.skip;
const prefix = `price_confirmer_${randomUUID().replaceAll('-', '').slice(0, 16)}`;

postgres.sequential('沿用管理员议价时的核价确认人 · 真实数据库', { timeout: 30_000 }, () => {
  let admin: FixtureActor;
  let otherAdmin: FixtureActor;
  let sales: FixtureActor;

  beforeAll(async () => {
    admin = await createFixtureUser(`${prefix}_admin`, Role.ADMIN, '议价管理员');
    otherAdmin = await createFixtureUser(`${prefix}_other`, Role.ADMIN, '提交管理员');
    sales = await createFixtureUser(`${prefix}_sales`, Role.SALES, '提交销售');
  });

  const read = (id: string) => db.order.findUniqueOrThrow({ where: { id }, include: { items: true, packagingGroups: true, pricingRevisions: { orderBy: { revision: 'asc' } } } });
  const confirmation = (snapshot: unknown) => (snapshot as { confirmation: { actorId: string; confirmedAt: string } | null }).confirmation;

  for (const submitter of ['外部销售', '另一位管理员'] as const) {
    it(`${submitter}提交 120 元议价草稿，工单与两次价格修订都记录议价管理员和议价时间`, async () => {
      const actor = submitter === '外部销售' ? sales : otherAdmin;
      const id = await createAdminPricedDraft(admin, sales, { itemAmount: '120.00' });
      const agreed = confirmation((await read(id)).items[0]!.pricingSnapshot)!;
      expect(agreed.actorId).toBe(admin.id);
      await submitWithLatestQuote(id, actor);
      const order = await read(id);
      expect(order).toMatchObject({ status: 'CONFIRMED', pricingStatus: 'ADMIN_CONFIRMED', pricingConfirmedById: admin.id, submitterId: sales.id });
      expect(order.pricingConfirmedAt?.toISOString()).toBe(agreed.confirmedAt);
      expect(order.items[0]!.subtotal.toFixed(2)).toBe('120.00');
      expect(confirmation(order.items[0]!.pricingSnapshot)).toEqual(agreed);
      expect(order.pricingRevisions.map(revision => [revision.source, revision.status, revision.createdById, confirmation(revision.snapshot)])).toEqual([
        ['EXTERNAL_SUBMIT_QUOTE', 'ADMIN_CONFIRMED', actor.id, { actorId: admin.id, confirmedAt: agreed.confirmedAt }],
        ['ORDER_READY_FOR_PRODUCTION', 'ADMIN_CONFIRMED', actor.id, { actorId: admin.id, confirmedAt: agreed.confirmedAt }],
      ]);
    });
  }

  it('只有包装单价是议价时，同样记录议价管理员', async () => {
    const id = await createAdminPricedDraft(admin, sales, { packagingAmount: '0.1' });
    await submitWithLatestQuote(id, sales);
    const order = await read(id);
    expect(order).toMatchObject({ pricingStatus: 'ADMIN_CONFIRMED', pricingConfirmedById: admin.id });
    expect(order.pricingConfirmedAt?.toISOString()).toBe(confirmation(order.packagingGroups[0]!.pricingSnapshot)!.confirmedAt);
  });

  it('没有议价时为系统自动确认，不记录确认人', async () => {
    const id = await createExternalDraft(sales, { quantity: 1000, unitsPerBag: 10, isSfCollect: true });
    await submitWithLatestQuote(id, sales);
    const order = await read(id);
    expect(order).toMatchObject({ status: 'CONFIRMED', pricingStatus: 'AUTO_CONFIRMED', pricingConfirmedById: null });
    expect(order.pricingRevisions.map(revision => confirmation(revision.snapshot))).toEqual([
      { actorId: null, confirmedAt: order.pricingConfirmedAt!.toISOString() }, { actorId: null, confirmedAt: order.pricingConfirmedAt!.toISOString() },
    ]);
  });

  it('仅有管理员附加费的重提单仍为系统自动确认；附加费明细保留录入的管理员', async () => {
    // 2,200 个寄付时快递费待核，工单停在待工厂确认；改到付重提后没有其他待核价项。
    const id = await createExternalDraft(sales, { quantity: 2200, unitsPerBag: 10 });
    await submitWithLatestQuote(id, sales);
    await saveOrderManualCharge({ orderId: id, chargeId: null, expectedPriceRevision: (await read(id)).priceRevision, categoryCode: 'OTHER_PACKAGING_FEE',
      description: '特殊包装', amount: '30.00', reason: '管理员核定', approvalReference: null }, admin);
    await rejectFactoryOrder({ orderId: id, reasonCode: 'DESIGN_ERROR', reasonNote: '设计图需调整', affectedFigs: [1], idempotencyKey: randomUUID() }, admin);
    await setOrderSfCollect(id, true, sales);
    await submitWithLatestQuote(id, sales);
    expect(await read(id)).toMatchObject({ status: 'CONFIRMED', pricingStatus: 'AUTO_CONFIRMED', pricingConfirmedById: null });
    expect(await db.orderCustomerCharge.findFirstOrThrow({ where: { orderId: id, category: { code: 'OTHER_PACKAGING_FEE' } } })).toMatchObject({ finalizedById: admin.id });
  });
});

import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { Role } from '@/generated/prisma/enums';
import { db } from '@/lib/db';
import { createOrderChangeRequest, previewOrderChangeRequestPricing, reviewOrderChangeRequest, withdrawOrderChangeRequest } from '../change-request';
import { deleteOrderManualCharge, saveOrderManualCharge } from '../commercial-details';
import { createExternalDraft, createFixtureUser, disposableDatabase, submitWithLatestQuote, type FixtureActor } from './fixtures/external-order';

vi.mock('server-only', () => ({}));
vi.mock('@/lib/notification/dispatch', () => ({ dispatchNotification: vi.fn(), enqueueNotificationInTransaction: vi.fn() }));

const postgres = disposableDatabase ? describe : describe.skip;
const prefix = `pending_fee_${randomUUID().replaceAll('-', '').slice(0, 16)}`;

postgres.sequential('待审申请期间的整单收费 · 真实数据库', { timeout: 30_000 }, () => {
  let admin: FixtureActor;
  let sales: FixtureActor;

  beforeAll(async () => {
    admin = await createFixtureUser(`${prefix}_admin`, Role.ADMIN, '待审收费管理员');
    sales = await createFixtureUser(`${prefix}_sales`, Role.SALES, '待审收费销售');
  });

  const facts = async (orderId: string) => {
    const order = await db.order.findUniqueOrThrow({ where: { id: orderId }, include: { customerCharges: true, changeRequests: true } });
    return { revision: order.revision, priceRevision: order.priceRevision, total: order.totalAmount.toFixed(2),
      charges: order.customerCharges.filter((charge) => charge.description === '特殊包装').length,
      requests: order.changeRequests.map((request) => request.status) };
  };
  const addCharge = async (orderId: string, chargeId: string | null = null) => {
    const { priceRevision } = await db.order.findUniqueOrThrow({ where: { id: orderId } });
    return saveOrderManualCharge({ orderId, chargeId, expectedPriceRevision: priceRevision, categoryCode: 'OTHER_PACKAGING_FEE',
      description: '特殊包装', amount: '30.00', reason: '管理员核定', approvalReference: null }, admin);
  };
  const requestDueDate = async (orderId: string) => {
    const order = await db.order.findUniqueOrThrow({ where: { id: orderId } });
    return createOrderChangeRequest({ orderId, expectedRevision: order.revision, expectedWorkOrderVersion: order.workOrderVersion, type: 'MODIFY',
      modifyKind: 'DUE_DATE', reason: '客户延期', items: [], promisedDate: new Date('2099-05-06T00:00:00.000Z') }, sales);
  };

  it('交期申请待审时拒绝新增与移除整单费用，业务版本不变，申请仍可批准', async () => {
    const orderId = await createExternalDraft(sales, { quantity: 2200, unitsPerBag: 10 });
    await submitWithLatestQuote(orderId, sales);
    const existing = await addCharge(orderId);
    const request = await requestDueDate(orderId);
    const before = await facts(orderId);
    expect(before.requests).toEqual(['PENDING']);

    await expect(addCharge(orderId)).rejects.toThrow('工单有待审批的修改申请');
    await expect(deleteOrderManualCharge({ orderId, chargeId: existing.chargeId, expectedPriceRevision: before.priceRevision, reason: '不再收取' }, admin))
      .rejects.toThrow('工单有待审批的修改申请');
    expect(await facts(orderId)).toEqual(before);

    const preview = await previewOrderChangeRequestPricing(request.id, admin);
    const reviewed = await reviewOrderChangeRequest({ requestId: request.id, decision: 'APPROVE', reviewRemark: null, expectedPriceRevision: preview.priceRevision,
      expectedQuoteToken: preview.quoteToken ?? undefined, expectedProductionFactsToken: preview.productionFactsToken, pendingChargeResolutions: [] }, admin);
    expect(reviewed.status).toBe('APPROVED');
  });

  it('申请撤回后可以照常添加整单费用', async () => {
    const orderId = await createExternalDraft(sales, { quantity: 2200, unitsPerBag: 10 });
    await submitWithLatestQuote(orderId, sales);
    const request = await requestDueDate(orderId);
    await withdrawOrderChangeRequest({ requestId: request.id }, sales);
    const before = await facts(orderId);
    await addCharge(orderId);
    expect(await facts(orderId)).toMatchObject({ charges: 1, requests: ['WITHDRAWN'], total: (Number(before.total) + 30).toFixed(2) });
  });
});

import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { Role } from '@/generated/prisma/enums';
import { db } from '@/lib/db';
import { createOrderChangeRequest, previewOrderChangeRequestPricing, reviewOrderChangeRequest } from '../change-request';
import { repairLegacyProductionFacts } from '../legacy-production-facts';
import { createExternalDraft, createFixtureUser, disposableDatabase, submitWithLatestQuote, type FixtureActor } from './fixtures/external-order';

vi.mock('server-only', () => ({}));
vi.mock('@/lib/notification/dispatch', () => ({ dispatchNotification: vi.fn(), enqueueNotificationInTransaction: vi.fn() }));

const postgres = disposableDatabase ? describe : describe.skip;
const prefix = `repair_request_${randomUUID().replaceAll('-', '').slice(0, 16)}`;

postgres.sequential('有待审核申请时补录历史包装资料 · 真实数据库', { timeout: 30_000 }, () => {
  let admin: FixtureActor;
  let sales: FixtureActor;

  beforeAll(async () => {
    admin = await createFixtureUser(`${prefix}_admin`, Role.ADMIN, '补录资料管理员');
    sales = await createFixtureUser(`${prefix}_sales`, Role.SALES, '补录资料销售');
  });

  /** 已确认工单删去包装组，等同于没有逐款包装记录的历史工单。 */
  async function legacyOrder() {
    const orderId = await createExternalDraft(sales, { quantity: 1000, unitsPerBag: 10, isSfCollect: true });
    await submitWithLatestQuote(orderId, sales);
    await db.orderPackagingGroup.deleteMany({ where: { orderId } });
    return orderId;
  }
  const facts = async (orderId: string) => {
    const order = await db.order.findUniqueOrThrow({ where: { id: orderId }, include: { _count: { select: { packagingGroups: true } } } });
    return { status: order.status, revision: order.revision, promisedDate: order.promisedDate?.toISOString().slice(0, 10) ?? null, packagingGroups: order._count.packagingGroups,
      repairLogs: await db.orderLog.count({ where: { orderId, action: 'LEGACY_PRODUCTION_FACTS_REPAIRED' } }) };
  };
  async function repair(orderId: string) {
    const order = await db.order.findUniqueOrThrow({ where: { id: orderId }, include: { items: true } });
    return repairLegacyProductionFacts({ orderId, expectedOrderRevision: order.revision, packagingMode: 'SINGLE_STYLE',
      items: order.items.map((item) => ({ itemId: item.id, unitsPerBag: 10 })) }, admin);
  }
  async function requestChange(orderId: string, type: 'MODIFY' | 'CANCEL') {
    const order = await db.order.findUniqueOrThrow({ where: { id: orderId } });
    const base = { orderId, expectedRevision: order.revision, expectedWorkOrderVersion: order.workOrderVersion, reason: '客户调整', items: [] };
    return (await createOrderChangeRequest(type === 'CANCEL' ? { ...base, type }
      : { ...base, type, modifyKind: 'DUE_DATE', promisedDate: new Date('2027-02-02T00:00:00.000Z') }, sales)).id;
  }

  it('先处理交期申请再补录，申请不会因补录失效', async () => {
    const orderId = await legacyOrder();
    const requestId = await requestChange(orderId, 'MODIFY');
    const before = await facts(orderId);
    expect(before).toMatchObject({ status: 'CONFIRMED', promisedDate: null, packagingGroups: 0 });

    await expect(repair(orderId)).rejects.toMatchObject({ name: 'LegacyProductionFactsError', message: '工单有待审核申请，请先处理申请，再补录生产资料' });
    expect(await facts(orderId)).toEqual(before);

    const preview = await previewOrderChangeRequestPricing(requestId, admin);
    await reviewOrderChangeRequest({ requestId, decision: 'APPROVE', reviewRemark: null, expectedPriceRevision: preview.priceRevision,
      expectedQuoteToken: preview.quoteToken ?? undefined, expectedProductionFactsToken: preview.productionFactsToken, pendingChargeResolutions: [] }, admin);
    expect((await db.orderChangeRequest.findUniqueOrThrow({ where: { id: requestId } })).status).toBe('APPROVED');
    await repair(orderId);
    expect(await facts(orderId)).toMatchObject({ promisedDate: '2027-02-02', packagingGroups: 1, repairLogs: 1 });
  });

  it('取消申请待审核时也不能补录，拒绝申请后可以补录', async () => {
    const orderId = await legacyOrder();
    const requestId = await requestChange(orderId, 'CANCEL');
    await expect(repair(orderId)).rejects.toThrow('请先处理申请');
    await reviewOrderChangeRequest({ requestId, decision: 'DENY', reviewRemark: '已开始备料' }, admin);
    await repair(orderId);
    expect(await facts(orderId)).toMatchObject({ packagingGroups: 1, repairLogs: 1 });
  });
});

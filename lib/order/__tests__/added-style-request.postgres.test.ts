import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { Role } from '@/generated/prisma/enums';
import { db } from '@/lib/db';
import { editAdminOrder } from '../admin-edit';
import { createOrderChangeRequest, previewOrderChangeRequestPricing, reviewOrderChangeRequest } from '../change-request';
import { createExternalDraft, createFixtureUser, disposableDatabase, submitWithLatestQuote, type FixtureActor } from './fixtures/external-order';

vi.mock('server-only', () => ({}));
vi.mock('@/lib/notification/dispatch', () => ({ dispatchNotification: vi.fn(), enqueueNotificationInTransaction: vi.fn() }));

const postgres = disposableDatabase ? describe : describe.skip;
const prefix = `added_style_${randomUUID().replaceAll('-', '').slice(0, 12)}`;

postgres.sequential('已保存工单增加款式 · 真实数据库', { timeout: 60_000 }, () => {
  let admin: FixtureActor;
  let sales: FixtureActor;

  beforeAll(async () => {
    admin = await createFixtureUser(`${prefix}_admin`, Role.ADMIN, '加款管理员');
    sales = await createFixtureUser(`${prefix}_sales`, Role.SALES, '加款销售');
  });

  /** 1,000 个的工单；旧工单没有包装组记录。 */
  async function savedOrder(input: { submitted: boolean; packagingGroups: boolean }) {
    const orderId = await createExternalDraft(sales, { quantity: 1000, unitsPerBag: 10 });
    if (input.submitted) await submitWithLatestQuote(orderId, sales);
    if (!input.packagingGroups) await db.orderPackagingGroup.deleteMany({ where: { orderId } });
    const order = await db.order.findUniqueOrThrow({ where: { id: orderId }, include: { items: true } });
    const added = { operation: 'ADD' as const, templateItemId: order.items[0]!.id, name: '新款式', quantity: 300 };
    return { order, added };
  }
  const savedFacts = async (orderId: string) => {
    const [order, requests] = await Promise.all([
      db.order.findUniqueOrThrow({ where: { id: orderId }, include: { items: true } }),
      db.orderChangeRequest.findMany({ where: { orderId }, select: { status: true } }),
    ]);
    return { total: order.totalAmount.toFixed(2), revision: order.revision, styles: order.items.length, requests: requests.map(row => row.status) };
  };
  const refusal = '不能增加款式，请新建工单录入新款式及其包装';

  it.each([
    ['没有包装组的草稿', { submitted: false, packagingGroups: false }],
    ['有包装组的草稿', { submitted: false, packagingGroups: true }],
    ['没有包装组的已提交工单', { submitted: true, packagingGroups: false }],
  ])('管理员编辑%s时拒绝增加款式并说明做法', async (_name, input) => {
    const { order, added } = await savedOrder(input);
    const before = await savedFacts(order.id);
    const command = { orderId: order.id, requestId: randomUUID(), expectedRevision: order.revision, expectedWorkOrderVersion: order.workOrderVersion,
      fields: { expectedEditVersion: order.editVersion }, items: [added], pendingChargeResolutions: [], itemPriceResolutions: [] };
    await expect(editAdminOrder(command, admin, 'preview')).rejects.toThrow(refusal);
    await expect(editAdminOrder(command, admin, 'save')).rejects.toThrow(refusal);
    expect(await savedFacts(order.id)).toEqual(before);
  });

  it.each([
    ['没有包装组', false],
    ['有包装组', true],
  ])('销售对%s的已提交工单申请增加款式时拒绝并说明做法', async (_name, packagingGroups) => {
    const { order, added } = await savedOrder({ submitted: true, packagingGroups });
    const before = await savedFacts(order.id);
    await expect(createOrderChangeRequest({ orderId: order.id, expectedRevision: order.revision, expectedWorkOrderVersion: order.workOrderVersion,
      type: 'MODIFY', modifyKind: 'OTHER', reason: '客户加款', items: [added] }, sales)).rejects.toThrow(refusal);
    expect(await savedFacts(order.id)).toEqual(before);
  });

  it.each([
    ['没有包装组', false],
    ['有包装组', true],
  ])('%s的工单以前留下的加款申请不能批准，管理员可以拒绝并解除待审状态', async (_name, packagingGroups) => {
    const { order, added } = await savedOrder({ submitted: false, packagingGroups });
    const request = await db.orderChangeRequest.create({ data: { orderId: order.id, requesterId: sales.id, baseRevision: order.revision, baseWorkOrderVersion: order.workOrderVersion,
      type: 'MODIFY', modifyKind: 'OTHER', reason: '客户加款', beforeSnapshot: {}, proposedChanges: { items: [{ ...added, frontFoilColors: ['亚金'], backFoilColors: [] }] } } });
    const advice = '不能增加款式，请拒绝本申请，再新建工单录入新款式及其包装';
    await expect(previewOrderChangeRequestPricing(request.id, admin)).rejects.toThrow(advice);
    await expect(reviewOrderChangeRequest({ requestId: request.id, decision: 'APPROVE', reviewRemark: null, expectedPriceRevision: order.priceRevision, expectedQuoteToken: `order-change-approval-v1:${'a'.repeat(64)}` }, admin)).rejects.toThrow(advice);
    expect(await savedFacts(order.id)).toMatchObject({ styles: 1, requests: ['PENDING'] });
    await reviewOrderChangeRequest({ requestId: request.id, decision: 'DENY', reviewRemark: '请新建工单录入新款' }, admin);
    expect(await savedFacts(order.id)).toMatchObject({ styles: 1, requests: ['DENIED'] });
  });
});

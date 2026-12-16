import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { Role } from '@/generated/prisma/enums';
import { db } from '@/lib/db';
import { summarizeAdminOrderChange } from '../admin-workspace';
import { createOrderChangeRequest, previewOrderChangeRequestPricing, reviewOrderChangeRequest } from '../change-request';
import { createExternalDraft, createFixtureUser, disposableDatabase, submitWithLatestQuote, type FixtureActor } from './fixtures/external-order';

vi.mock('server-only', () => ({}));
vi.mock('@/lib/notification/dispatch', () => ({ dispatchNotification: vi.fn(), enqueueNotificationInTransaction: vi.fn() }));

const postgres = disposableDatabase ? describe : describe.skip;
const prefix = `pack_change_${randomUUID().replaceAll('-', '').slice(0, 16)}`;

postgres.sequential('申请修改包装数量 · 真实数据库', { timeout: 30_000 }, () => {
  let admin: FixtureActor;
  let sales: FixtureActor;

  beforeAll(async () => {
    admin = await createFixtureUser(`${prefix}_admin`, Role.ADMIN, '包装变更管理员');
    sales = await createFixtureUser(`${prefix}_sales`, Role.SALES, '包装变更销售');
  });

  async function submittedOrder(unitsPerBag: number) {
    const orderId = await createExternalDraft(sales, { quantity: 1000, unitsPerBag });
    await submitWithLatestQuote(orderId, sales);
    return db.order.findUniqueOrThrow({ where: { id: orderId }, include: { items: true, packagingGroups: true } });
  }
  type Order = Awaited<ReturnType<typeof submittedOrder>>;
  const request = (order: Order, change: { pack?: number; quantity?: number; name?: string }) => createOrderChangeRequest({
    orderId: order.id, expectedRevision: order.revision, expectedWorkOrderVersion: order.workOrderVersion,
    type: 'MODIFY', modifyKind: 'OTHER', reason: '客户调整包装', items: [{ operation: 'UPDATE', itemId: order.items[0]!.id, ...change }],
  }, sales);
  async function approve(requestId: string) {
    const preview = await previewOrderChangeRequestPricing(requestId, admin);
    await reviewOrderChangeRequest({ requestId, decision: 'APPROVE', reviewRemark: null, expectedPriceRevision: preview.priceRevision,
      expectedQuoteToken: preview.quoteToken ?? undefined, expectedProductionFactsToken: preview.productionFactsToken, pendingChargeResolutions: [] }, admin);
    return preview;
  }

  it.each([
    [10, 5, 100, 200],
    [5, 10, 200, 100],
  ])('只把每袋数量从 %i 改为 %i 时，申请和预览都记录前后数量与袋数', async (before, after, bagsBefore, bagsAfter) => {
    const order = await submittedOrder(before);
    const [item, group] = [order.items[0]!, order.packagingGroups[0]!];
    const created = await request(order, { pack: after });
    const packaging = {
      items: [{ itemId: item.id, mode: 'SINGLE_STYLE', before, after }],
      groups: [{ groupId: group.id, sequence: 1, mode: 'SINGLE_STYLE', before: bagsBefore, after: bagsAfter }],
    };
    const stored = await db.orderChangeRequest.findUniqueOrThrow({ where: { id: created.id } });
    expect(stored.proposedChanges).toMatchObject({ packaging });
    expect(summarizeAdminOrderChange(stored.proposedChanges, order.items)).toBe(`第 1 款每袋数量 ${before} 个 → ${after} 个；袋数 ${bagsBefore} 袋 → ${bagsAfter} 袋`);

    expect((await approve(created.id)).packaging).toEqual(packaging);
    expect(await db.orderPackagingGroup.findUniqueOrThrow({ where: { id: group.id }, include: { lines: true } }))
      .toMatchObject({ actualBagCount: bagsAfter, lines: [{ unitsPerBag: after }] });
    expect((await db.orderChangeRequest.findUniqueOrThrow({ where: { id: created.id } })).proposedChanges).toMatchObject({ packaging });
  });

  it('只改款式数量时记录袋数变化，不把每袋数量列为变化', async () => {
    const order = await submittedOrder(10);
    const created = await request(order, { quantity: 1200 });
    const { packaging } = await approve(created.id);
    expect(packaging).toMatchObject({ items: [], groups: [{ before: 100, after: 120 }] });
  });

  it('申请带回原来的每袋数量时不记为变化', async () => {
    const order = await submittedOrder(10);
    const created = await request(order, { name: '新款名', pack: 10 });
    const stored = await db.orderChangeRequest.findUniqueOrThrow({ where: { id: created.id } });
    expect(stored.proposedChanges).toMatchObject({ packaging: { items: [], groups: [] } });
    expect(summarizeAdminOrderChange(stored.proposedChanges, order.items)).toBe('第 1 款修改名称');
  });
});

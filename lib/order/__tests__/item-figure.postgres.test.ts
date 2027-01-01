import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { Role } from '@/generated/prisma/enums';
import { db } from '@/lib/db';
import { holdFactoryOrder } from '../admin-workflow';
import { createOrderChangeRequest, previewOrderChangeRequestPricing, reviewOrderChangeRequest } from '../change-request';
import { orderItemFigure } from '../item-figure';
import { getSalesOrderDetailById } from '../sales-detail-query';
import { createExternalDraft, createFixtureUser, disposableDatabase, submitWithLatestQuote, type FixtureActor } from './fixtures/external-order';

vi.mock('server-only', () => ({}));
vi.mock('@/lib/notification/dispatch', () => ({ dispatchNotification: vi.fn(), enqueueNotificationInTransaction: vi.fn() }));

const postgres = disposableDatabase ? describe : describe.skip;
const prefix = `item_figure_${randomUUID().replaceAll('-', '').slice(0, 12)}`;

postgres.sequential('款号统一取图号，没有图号时取序号 · 真实数据库', { timeout: 60_000 }, () => {
  let admin: FixtureActor;
  let sales: FixtureActor;

  beforeAll(async () => {
    admin = await createFixtureUser(`${prefix}_admin`, Role.ADMIN, '款号管理员');
    sales = await createFixtureUser(`${prefix}_sales`, Role.SALES, '款号销售');
  });

  /** 已提交的两款工单，第二款的图号由参数指定；重做单的款式没有图号。 */
  async function submittedOrder(figures: readonly [number | null, number | null]) {
    const orderId = await createExternalDraft(sales, { quantity: 1000, unitsPerBag: 5, mixedSecondStyle: true });
    await submitWithLatestQuote(orderId, sales);
    await db.orderItem.updateMany({ where: { orderId }, data: { fig: null } });
    for (const sequence of [1, 2]) {
      await db.orderItem.update({ where: { orderId_sequence: { orderId, sequence } }, data: { fig: figures[sequence - 1] } });
    }
    return orderId;
  }
  const decision = (orderId: string, affectedFigs: number[]) =>
    ({ orderId, reasonCode: 'DESIGN_ERROR' as const, reasonNote: '图稿模糊', affectedFigs, idempotencyKey: randomUUID() });

  it('删除过款式的工单按打印单图号暂停，销售端列表与受影响款式使用同一款号', async () => {
    const orderId = await submittedOrder([1, 3]);
    await expect(holdFactoryOrder(decision(orderId, [2]), admin)).rejects.toThrow('受影响款号不属于该工单：2');
    await holdFactoryOrder(decision(orderId, [3]), admin);
    const detail = await getSalesOrderDetailById(sales, orderId);
    expect(detail?.workflowDecision?.affectedFigs).toEqual([3]);
    expect(detail?.items.map(orderItemFigure)).toEqual([1, 3]);
    expect(detail?.packagingGroups.flatMap((group) => group.lines.map((line) => line.itemFigure))).toEqual([1, 3]);
    expect(detail?.shipments.flatMap((shipment) => shipment.lines.map((line) => line.itemFigure))).toEqual([1, 3]);
  });

  const loadOrder = (orderId: string) => db.order.findUniqueOrThrow({ where: { id: orderId }, include: { items: { orderBy: { sequence: 'asc' } } } });
  async function requestQuantity(orderId: string, quantity: number) {
    const order = await loadOrder(orderId);
    return createOrderChangeRequest({ orderId, expectedRevision: order.revision, expectedWorkOrderVersion: order.workOrderVersion, type: 'MODIFY', modifyKind: 'OTHER',
      reason: '客户减量', items: order.items.map((item) => ({ operation: 'UPDATE' as const, itemId: item.id, quantity })) }, sales);
  }

  it.each([
    [[1, 3], '款式 3 '],
    [[9, 4], '款式 4 '],
    [[null, null], '款式 2 '],
    // 第一款没有图号、按序号显示 1，与第二款的图号 1 相同，提示加上款名。
    [[null, 1], '款式 1（混装款式）'],
  ] as const)('图号 %j 的工单修改数量时，无法自动核价的提示使用打印单图号', async (figures, label) => {
    const orderId = await submittedOrder(figures);
    const second = (await loadOrder(orderId)).items[1]!;
    await db.orderItem.update({ where: { id: second.id }, data: { name: '混装款式', pricingGroup: '不存在的计价组' } });
    await expect(requestQuantity(orderId, 900)).rejects.toThrow(label);
  });

  it('图号不进入改单的报价快照和审批凭证', async () => {
    const orderId = await submittedOrder([1, 2]);
    const request = await requestQuantity(orderId, 900);
    const preview = await previewOrderChangeRequestPricing(request.id, admin);
    await db.orderItem.update({ where: { orderId_sequence: { orderId, sequence: 2 } }, data: { fig: 3 } });
    const { quoteToken, newTotal } = await previewOrderChangeRequestPricing(request.id, admin);
    expect({ quoteToken, newTotal }).toEqual({ quoteToken: preview.quoteToken, newTotal: preview.newTotal });
    await reviewOrderChangeRequest({ requestId: request.id, decision: 'APPROVE', reviewRemark: null, expectedPriceRevision: preview.priceRevision,
      expectedQuoteToken: preview.quoteToken!, expectedProductionFactsToken: preview.productionFactsToken, pendingChargeResolutions: [] }, admin);
    const approved = await loadOrder(orderId);
    expect(approved.totalAmount.toFixed(2)).toBe(preview.newTotal);
    expect(approved.items.map((item) => item.fig)).toEqual([1, 3]);
    expect(approved.items.map((item) => (item.pricingSnapshot as { input?: { fig?: number } }).input?.fig)).toEqual([1, 2]);
  });

  it('款式没有图号时按显示的序号暂停', async () => {
    const orderId = await submittedOrder([null, null]);
    await expect(holdFactoryOrder(decision(orderId, [3]), admin)).rejects.toThrow('受影响款号不属于该工单：3');
    await expect(holdFactoryOrder(decision(orderId, [2]), admin)).resolves.toBeDefined();
  });
});

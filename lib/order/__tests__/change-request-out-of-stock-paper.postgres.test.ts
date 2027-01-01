import { randomUUID } from 'node:crypto';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { Role } from '@/generated/prisma/enums';
import { db } from '@/lib/db';
import { setPaperOutOfStock } from '@/lib/material';
import { submitOrder } from '@/lib/order';
import { createOrderChangeRequest, previewOrderCancellationSettlement, previewOrderChangeRequestPricing, reviewOrderChangeRequest } from '../change-request';
import { createPricedDraft, createSubmittedOrder, previewAndApprove, readPricedOrder, requestChange, type SubmittedOrderSpec } from './fixtures/change-request-pricing';
import { createFixtureUser, disposableDatabase, type FixtureActor } from './fixtures/external-order';

vi.mock('server-only', () => ({}));
vi.mock('@/lib/notification/dispatch', () => ({ dispatchNotification: vi.fn(), enqueueNotificationInTransaction: vi.fn() }));

const postgres = disposableDatabase ? describe : describe.skip;
const prefix = `stock_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
/** 其他数据库测试不使用的纸张，避免并行运行时互相影响。 */
const PAPER = { paperType: '200g触感纸', paperWeightGsm: 200 };
const ORDER: SubmittedOrderSpec = { quantities: [1000], unitsPerBag: 10, packaging: 'SINGLE_STYLE', customPaper: PAPER };

postgres.sequential('纸张缺货后的已提交工单 · 真实数据库', { timeout: 60_000 }, () => {
  let admin: FixtureActor;
  let sales: FixtureActor;
  let paperId: string;

  beforeAll(async () => {
    admin = await createFixtureUser(`${prefix}_admin`, Role.ADMIN, '缺货纸张管理员');
    sales = await createFixtureUser(`${prefix}_sales`, Role.SALES, '缺货纸张销售');
    paperId = (await db.material.findFirstOrThrow({ where: { category: 'PAPER', name: PAPER.paperType } })).id;
  });
  afterEach(async () => {
    await setPaperOutOfStock(paperId, false);
    await db.material.update({ where: { id: paperId }, data: { isActive: true } });
  });

  async function requestCancellation(orderId: string) {
    const order = await readPricedOrder(orderId);
    return createOrderChangeRequest({ orderId, expectedRevision: order.revision, expectedWorkOrderVersion: order.workOrderVersion, type: 'CANCEL', reason: '客户取消', items: [] }, sales);
  }

  it('原款式改数量可以申请、预览和批准，金额与有货时一致', async () => {
    const [inStock, outOfStock] = [await createSubmittedOrder(sales, ORDER), await createSubmittedOrder(sales, ORDER)];
    const normal = await requestChange(inStock, sales, [{ index: 0, quantity: 900 }]);
    const expected = await previewOrderChangeRequestPricing(normal.id, admin);

    await setPaperOutOfStock(paperId, true);
    const request = await requestChange(outOfStock, sales, [{ index: 0, quantity: 900 }]);
    const { preview, reviewed } = await previewAndApprove(request.id, admin);
    expect(reviewed.status).toBe('APPROVED');
    expect(preview.newTotal).toBe(expected.newTotal);
    const order = await readPricedOrder(outOfStock);
    expect([order.items[0]!.quantity, order.totalAmount.toFixed(2)]).toEqual([900, expected.newTotal]);
  });

  it('申请提交后纸张才缺货，仍可预览和批准', async () => {
    const orderId = await createSubmittedOrder(sales, ORDER);
    const request = await requestChange(orderId, sales, [{ index: 0, quantity: 900 }]);
    await setPaperOutOfStock(paperId, true);
    expect((await previewAndApprove(request.id, admin)).reviewed.status).toBe('APPROVED');
  });

  it('取消结算照常给出参考金额并可批准', async () => {
    const orderId = await createSubmittedOrder(sales, ORDER);
    const request = await requestCancellation(orderId);
    const expected = await previewOrderCancellationSettlement({ requestId: request.id, producedQty: 500 }, admin);
    await setPaperOutOfStock(paperId, true);
    const preview = await previewOrderCancellationSettlement({ requestId: request.id, producedQty: 500 }, admin);
    expect(preview.referenceSettleFee).toBe(expected.referenceSettleFee);
    const reviewed = await reviewOrderChangeRequest({ requestId: request.id, decision: 'APPROVE', reviewRemark: null, producedQty: 500, settleFee: preview.referenceSettleFee,
      expectedPriceRevision: preview.priceRevision, expectedQuoteToken: preview.quoteToken, expectedProductionFactsToken: preview.productionFactsToken }, admin);
    expect(reviewed.status).toBe('APPROVED');
  });

  it('改选规格的款式按重新选用处理，缺货时拒绝并写明第几款和纸张', async () => {
    const orderId = await createSubmittedOrder(sales, { ...ORDER, quantities: [500, 500], packaging: 'EACH' });
    const order = await readPricedOrder(orderId);
    const target = await db.product.findFirstOrThrow({ where: { category: 'CUSTOM_FLAT_FOIL', isActive: true, id: { not: order.items[1]!.productId! } } });
    await setPaperOutOfStock(paperId, true);
    await expect(createOrderChangeRequest({ orderId, expectedRevision: order.revision, expectedWorkOrderVersion: order.workOrderVersion, type: 'MODIFY', modifyKind: 'OTHER', reason: '客户改规格',
      items: [{ operation: 'UPDATE', itemId: order.items[1]!.id, targetProductId: target.id, specification: target.specification! }] }, sales)).rejects.toThrow('修改后整单无法自动核价：第 2 款纸张 200g触感纸 已停用或缺货，请重新选择');
  });

  it.each([false, true])('纸张停用后（同时缺货：%s）仍可改数量和取消结算，金额与启用时一致', async (outOfStock) => {
    const [active, disabled] = [await createSubmittedOrder(sales, ORDER), await createSubmittedOrder(sales, ORDER)];
    const expected = await previewOrderChangeRequestPricing((await requestChange(active, sales, [{ index: 0, quantity: 900 }])).id, admin);
    await db.material.update({ where: { id: paperId }, data: { isActive: false, outOfStock } });
    const { preview, reviewed } = await previewAndApprove((await requestChange(disabled, sales, [{ index: 0, quantity: 900 }])).id, admin);
    expect([reviewed.status, preview.newTotal]).toEqual(['APPROVED', expected.newTotal]);
    const cancellation = await previewOrderCancellationSettlement({ requestId: (await requestCancellation(disabled)).id, producedQty: 500 }, admin);
    expect(cancellation.referenceSettleFee).not.toBeNull();
  });

  it('草稿和被驳回的工单不能使用停用纸张改数量', async () => {
    const [draft, rejected] = [await createPricedDraft(sales, ORDER), await createSubmittedOrder(sales, ORDER)];
    await db.order.update({ where: { id: rejected }, data: { status: 'REJECTED' } });
    await db.material.update({ where: { id: paperId }, data: { isActive: false } });
    for (const orderId of [draft, rejected]) await expect(requestChange(orderId, sales, [{ index: 0, quantity: 900 }])).rejects.toThrow('已停用');
  });

  it('草稿和被驳回的工单仍不能使用缺货纸张改数量或提交', async () => {
    const draft = await createPricedDraft(sales, ORDER);
    const rejected = await createSubmittedOrder(sales, ORDER);
    await db.order.update({ where: { id: rejected }, data: { status: 'REJECTED' } });
    await setPaperOutOfStock(paperId, true);
    for (const orderId of [draft, rejected]) {
      await expect(requestChange(orderId, sales, [{ index: 0, quantity: 900 }])).rejects.toThrow('缺货');
      await expect(submitOrder(orderId, sales, new Date(), 'expired')).rejects.toThrow('缺货');
    }
  });
});

import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { Role } from '@/generated/prisma/enums';
import { db } from '@/lib/db';
import { feeEditorCommand } from '../admin-fee-draft';
import { confirmHistoricalBlankPrice, readHistoricalBlankPriceEditor } from '../confirm-historical-blank-price';
import { finalizeOrderPricing, previewOrderPricingReview } from '../pricing-review';
import { inspectOrderProductionReadinessInTx } from '../production-readiness';
import { createExternalDraft, createFixtureUser, disposableDatabase, submitWithLatestQuote, type FixtureActor } from './fixtures/external-order';

vi.mock('server-only', () => ({}));
vi.mock('@/lib/notification/dispatch', () => ({ dispatchNotification: vi.fn(), enqueueNotificationInTransaction: vi.fn() }));

const postgres = disposableDatabase ? describe : describe.skip;
const prefix = `historical_item_${randomUUID().replaceAll('-', '').slice(0, 12)}`;

postgres.sequential('没有计价快照的历史款式首次改价 · 真实数据库', { timeout: 60_000 }, () => {
  let admin: FixtureActor;
  let sales: FixtureActor;

  beforeAll(async () => {
    admin = await createFixtureUser(`${prefix}_admin`, Role.ADMIN, '历史款式管理员');
    sales = await createFixtureUser(`${prefix}_sales`, Role.SALES, '历史款式销售');
  });

  /** 已确认的 1,000 个工单，把款式还原成只有建议单价或没有任何建议价的旧记录。 */
  async function historicalOrder(suggestedUnitPrice: string | null) {
    const orderId = await createExternalDraft(sales, { quantity: 1000, unitsPerBag: 10 });
    await submitWithLatestQuote(orderId, sales);
    await db.$transaction(async (tx) => {
      // 旧建议单价由触发器禁止写入，只在本事务中停用触发器来还原旧数据。
      await tx.$executeRaw`SET LOCAL session_replication_role = replica`;
      await tx.$executeRaw`UPDATE "OrderItem" SET "pricingSnapshot" = NULL, "suggestedPrice" = ${suggestedUnitPrice}::numeric,
        "suggestedSubtotal" = ${suggestedUnitPrice}::numeric * quantity WHERE "orderId" = ${orderId}`;
    });
    return orderId;
  }
  const readOrder = (orderId: string) => db.order.findUniqueOrThrow({ where: { id: orderId }, include: { items: true } });
  const readiness = async (orderId: string) => {
    const { ready, issues } = await inspectOrderProductionReadinessInTx(db, orderId);
    return { ready, issues };
  };

  it.each([
    ['有建议单价', '0.13', '130.00'],
    ['没有建议价', null, null],
  ])('%s时可以首次修改加工单价，原建议价保留', async (_name, suggestedUnitPrice, suggestedSubtotal) => {
    const orderId = await historicalOrder(suggestedUnitPrice);
    const before = await readOrder(orderId);
    const item = before.items[0]!;
    const review = await previewOrderPricingReview(orderId, admin, new Date(), true);
    const unitPrice = item.unitPrice.plus('0.12').toFixed(4);
    await finalizeOrderPricing(feeEditorCommand(review, { [`${item.id}:unit`]: unitPrice }, '客户协议价'), admin);

    const after = await readOrder(orderId);
    const stored = after.items[0]!;
    expect(after.priceRevision).toBe(before.priceRevision + 1);
    expect(after.totalAmount.minus(before.totalAmount).toFixed(2)).toBe('120.00');
    expect(stored.unitPrice.toFixed(4)).toBe(unitPrice);
    expect([stored.suggestedPrice?.toFixed(2) ?? null, stored.suggestedSubtotal?.toFixed(2) ?? null]).toEqual([suggestedUnitPrice, suggestedSubtotal]);
    expect(stored.pricingSnapshot).toMatchObject({ version: 1, complete: suggestedSubtotal !== null, suggestedSubtotal, status: 'ADMIN_CONFIRMED' });
    expect((await previewOrderPricingReview(orderId, admin, new Date(), true)).items[0]).toMatchObject({ complete: true, currentUnitPrice: unitPrice });
  });

  it.each([
    ['有建议单价', '0.13', '130.00'],
    ['没有建议价', null, null],
  ])('%s时可以首次确认材料单价，工单金额不变且不变成待核价', async (_name, suggestedUnitPrice, suggestedSubtotal) => {
    const orderId = await historicalOrder(suggestedUnitPrice);
    const before = await readOrder(orderId);
    const item = before.items[0]!;
    const reviewBefore = await previewOrderPricingReview(orderId, admin, new Date(), true);
    expect(await readiness(orderId)).toEqual({ ready: true, issues: [] });
    for (const [index, unitPrice] of ['0.1450', '0.1500'].entries()) {
      await confirmHistoricalBlankPrice({ orderId, itemId: item.id, expectedOrderRevision: before.revision,
        expectedPriceRevision: before.priceRevision + index, unitPrice, reason: '采购单核实' }, admin);
    }

    const after = await readOrder(orderId);
    const stored = after.items[0]!;
    expect(after.priceRevision).toBe(before.priceRevision + 2);
    expect(after.totalAmount.toFixed(2)).toBe(before.totalAmount.toFixed(2));
    expect([stored.unitPrice, stored.fixedFee, stored.subtotal].map(String)).toEqual([item.unitPrice, item.fixedFee, item.subtotal].map(String));
    expect(stored.pricingSnapshot).toMatchObject({ version: 1, complete: suggestedSubtotal !== null, suggestedSubtotal,
      blankMaterialConfirmation: { unitPrice: '0.1500', reason: '采购单核实' } });
    expect((await readHistoricalBlankPriceEditor(orderId, admin))?.items).toMatchObject([{ id: item.id, unitPrice: '0.1500' }]);
    // 已确认的加工价不因补录材料价重新变成待核价，也不阻止下发生产。
    expect((await previewOrderPricingReview(orderId, admin, new Date(), true)).items).toEqual(reviewBefore.items);
    expect(await readiness(orderId)).toEqual({ ready: true, issues: [] });
  });
});

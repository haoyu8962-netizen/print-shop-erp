import { randomUUID } from 'node:crypto';
import Decimal from 'decimal.js';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { Role } from '@/generated/prisma/enums';
import { db } from '@/lib/db';
import { createOrderChangeRequest, previewOrderCancellationSettlement, reviewOrderChangeRequest } from '../change-request';
import { parseOrderListQuery } from '../list-query';
import { getSalesOrderDetailById } from '../sales-detail-query';
import { salesOrderAmountPresentation } from '../sales-list-presentation';
import { listSalesOrdersPage, sanitizeSalesOrderListQuery } from '../sales-list-query';
import { createExternalDraft, createFixtureUser, disposableDatabase, submitWithLatestQuote, type FixtureActor } from './fixtures/external-order';

vi.mock('server-only', () => ({}));
vi.mock('@/lib/notification/dispatch', () => ({ dispatchNotification: vi.fn(), enqueueNotificationInTransaction: vi.fn() }));

const postgres = disposableDatabase ? describe : describe.skip;
const prefix = `sales_cancel_fee_${randomUUID().replaceAll('-', '').slice(0, 12)}`;

// 每个用例都走完建单到取消的真实事务，单独放宽时限。
postgres.sequential('销售查看取消结算费用 · 真实数据库', { timeout: 30_000 }, () => {
  let admin: FixtureActor;
  let sales: FixtureActor;

  beforeAll(async () => {
    admin = await createFixtureUser(`${prefix}_admin`, Role.ADMIN, '取消费用管理员');
    sales = await createFixtureUser(`${prefix}_sales`, Role.SALES, '取消费用销售');
  });

  async function salesViews(orderId: string) {
    const detail = (await getSalesOrderDetailById(sales, orderId))!;
    const { rows } = await listSalesOrdersPage(sales, sanitizeSalesOrderListQuery(parseOrderListQuery({}).query));
    return [detail, rows.find(row => row.id === orderId)!];
  }
  const sum = (lines: ReadonlyArray<{ amount: string | null }>) =>
    lines.reduce((total, line) => total.plus(line.amount ?? 0), new Decimal(0)).toFixed(2);

  it.each([
    ['0.00', undefined],
    ['50.00', '客户同意承担备料费用'],
  ])('未生产的工单按 %s 元取消结算后，详情与列表只把结算金额算作应付，原报价另列', async (settleFee, reason) => {
    const orderId = await createExternalDraft(sales, { quantity: 1000, unitsPerBag: 10 });
    await submitWithLatestQuote(orderId, sales);
    const order = await db.order.findUniqueOrThrow({ where: { id: orderId } });
    const originalAmount = order.confirmedFee!.toFixed(2);
    const before = await salesViews(orderId);
    for (const view of before) {
      expect(sum(view.feeLines)).toBe(originalAmount);
      expect(view.originalFee).toBeNull();
    }

    const request = await createOrderChangeRequest({ orderId, expectedRevision: order.revision, expectedWorkOrderVersion: order.workOrderVersion,
      type: 'CANCEL', reason: '客户不再需要', items: [] }, sales);
    const preview = await previewOrderCancellationSettlement({ requestId: request.id, producedQty: 0 }, admin);
    expect(preview.referenceSettleFee).toBe('0.00');
    await reviewOrderChangeRequest({ requestId: request.id, decision: 'APPROVE', reviewRemark: null, producedQty: 0, pendingChargeResolutions: [],
      settleFee, settleFeeAdjustmentReason: reason, expectedPriceRevision: preview.priceRevision, expectedQuoteToken: preview.quoteToken,
      expectedProductionFactsToken: preview.productionFactsToken }, admin);

    const after = await salesViews(orderId);
    for (const [index, view] of after.entries()) {
      expect(view).toMatchObject({ status: 'CANCELLED', totalAmount: settleFee });
      expect(salesOrderAmountPresentation(view)).toMatchObject({ estimated: false, pending: false });
      expect(view.feeLines).toEqual([{ id: 'cancellation', label: '取消结算金额', amount: settleFee, estimated: false }]);
      expect(view.originalFee).toEqual({ amount: originalAmount, lines: before[index]!.feeLines });
    }
    // 核定依据只供工厂内部查看。
    expect(JSON.stringify(after)).not.toContain('客户同意承担备料费用');
  });
});

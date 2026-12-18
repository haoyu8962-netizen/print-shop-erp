import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { Role } from '@/generated/prisma/enums';
import { db } from '@/lib/db';
import { createExternalDraft, createFixtureUser, disposableDatabase, submitWithLatestQuote, type FixtureActor } from '@/lib/order/__tests__/fixtures/external-order';
import { feeEditorCommand } from '@/lib/order/admin-fee-draft';
import { finalizeOrderPricing, previewOrderPricingReview } from '@/lib/order/pricing-review';
import { analyticsCsv } from '../export';
import { parseAnalyticsFilters } from '../filters';
import { getAnalyticsOverview } from '../overview';
import { getAnalyticsReport } from '../service';

vi.mock('server-only', () => ({}));
vi.mock('@/lib/notification/dispatch', () => ({ dispatchNotification: vi.fn(), enqueueNotificationInTransaction: vi.fn() }));

const postgres = disposableDatabase ? describe : describe.skip;
const prefix = `unpriced_${randomUUID().replaceAll('-', '').slice(0, 16)}`;

// 每个用例使用独立销售账号，统计只覆盖该账号的工单。
postgres.sequential('经营分析待核加工费 · 真实数据库', { timeout: 30_000 }, () => {
  let admin: { id: string; role: 'ADMIN' };
  beforeAll(async () => {
    admin = { id: (await createFixtureUser(`${prefix}_admin`, Role.ADMIN, '分析管理员')).id, role: 'ADMIN' };
  });

  async function submitted(sales: FixtureActor, input: Parameters<typeof createExternalDraft>[1]) {
    const orderId = await createExternalDraft(sales, input);
    await submitWithLatestQuote(orderId, sales);
    await db.order.update({ where: { id: orderId }, data: { submittedAt: new Date('2026-05-20T04:00:00Z') } });
    return db.order.findUniqueOrThrow({ where: { id: orderId }, include: { packagingGroups: true } });
  }
  async function analytics(sales: FixtureActor) {
    const filters = parseAnalyticsFilters({ view: 'orders', from: '2026-05-20', to: '2026-05-20', sales: sales.id });
    const report = await getAnalyticsReport(admin, filters, true);
    const overviewFilters = { ...filters, view: 'overview' as const };
    return {
      processing: report.details.rows.map(row => row[4]!.value),
      metric: report.metrics[1]!,
      composition: report.tables.find(table => table.title === '收费构成')!,
      csv: analyticsCsv(report, filters),
      overview: (await getAnalyticsOverview(admin, overviewFilters)).metrics[1]!,
      overviewExport: (await getAnalyticsReport(admin, overviewFilters, true)).metrics[1]!,
    };
  }

  it('只有快递费待核时照常显示已报价的加工费', async () => {
    const sales = await createFixtureUser(`${prefix}_freight`, Role.SALES, '快递费待核销售');
    const order = await submitted(sales, { quantity: 2200, unitsPerBag: 10 });
    expect(order).toMatchObject({ pricingStatus: 'PENDING_ADMIN_CONFIRMATION', quotedFeeCompleteness: 'EXCLUDES_MANUAL_ITEMS', confirmedFee: null });
    expect(order.processingAmount.toFixed(2)).toBe('396.00');

    const result = await analytics(sales);
    expect(result.processing).toEqual(['396.00']);
    expect(result.csv).toContain('"2026-05-20","396.00",');
    expect(result.composition.note).toContain('1 单的分项待核对');
    for (const metric of [result.metric, result.overview, result.overviewExport]) expect(metric).toMatchObject({ value: '396.00', hint: '含入袋加工费' });
  });

  it('款式待核价时总览页面、总览导出和订单与收费说明一致', async () => {
    const sales = await createFixtureUser(`${prefix}_item`, Role.SALES, '款式待核销售');
    const order = await submitted(sales, { quantity: 1000, unitsPerBag: 1, mixedSecondStyle: true, customSizeSecondStyle: true, isSfCollect: true });
    const known = order.processingAmount.toFixed(2);

    const result = await analytics(sales);
    expect(result.processing).toEqual([null]);
    for (const metric of [result.metric, result.overview, result.overviewExport]) {
      expect(metric).toMatchObject({ value: known, hint: '含入袋加工费；1 单待核价，仅含已报价部分' });
    }

    // 核定终价后显示全额，不再注明待核价。
    const preview = await previewOrderPricingReview(order.id, admin, new Date(), true);
    const unpricedItems = preview.items.filter(item => !item.complete);
    expect(unpricedItems).toHaveLength(1);
    const values = Object.fromEntries([
      ...unpricedItems.flatMap(item => [[`${item.itemId}:unit`, '0.5000'], [`${item.itemId}:fixed`, '0']]),
      ...preview.packagingGroups.filter(group => !group.complete).map(group => [`${group.packagingGroupId}:unit`, '0.1000']),
    ]);
    await finalizeOrderPricing(feeEditorCommand(preview, values, '核定加工费'), admin);
    const confirmed = await db.order.findUniqueOrThrow({ where: { id: order.id } });
    expect(confirmed.processingAmount.greaterThan(order.processingAmount)).toBe(true);
    const after = await analytics(sales);
    expect(after.processing).toEqual([confirmed.processingAmount.toFixed(2)]);
    for (const metric of [after.metric, after.overview, after.overviewExport]) expect(metric.hint).toBe('含入袋加工费');
  });

  it('入袋费待核时加工费显示待核对', async () => {
    const sales = await createFixtureUser(`${prefix}_packaging`, Role.SALES, '入袋费待核销售');
    const order = await submitted(sales, { quantity: 2200, unitsPerBag: 10 });
    // 与提交时入袋费无法自动报价的保存结果相同。
    await db.orderPackagingGroup.update({ where: { id: order.packagingGroups[0]!.id }, data: {
      suggestedSubtotal: null,
      pricingSnapshot: { source: 'EXTERNAL_SUBMIT_MANUAL_REQUIRED', actual: { amount: null, overrideReason: null, provisional: true } },
    } });

    const result = await analytics(sales);
    expect(result.processing).toEqual([null]);
    for (const metric of [result.metric, result.overview]) expect(metric.hint).toBe('含入袋加工费；1 单待核价，仅含已报价部分');
  });
});

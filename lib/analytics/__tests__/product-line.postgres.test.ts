import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { Role, type OrderItemPricingRoute, type OrderPurpose } from '@/generated/prisma/enums';
import { getCategoryDistribution } from '@/lib/dashboard/owner-charts';
import { db } from '@/lib/db';
import { createFixtureUser, disposableDatabase, type FixtureActor } from '@/lib/order/__tests__/fixtures/external-order';
import { analyticsCsv } from '../export';
import { parseAnalyticsFilters } from '../filters';
import { getAnalyticsOverview } from '../overview';
import { getAnalyticsReport } from '../service';

vi.mock('server-only', () => ({}));

const postgres = disposableDatabase ? describe : describe.skip;
const prefix = `product_line_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
/** 其他套件不使用的月份。 */
const submittedAt = new Date('2026-02-10T04:00:00Z');

postgres.sequential('产品线分布 · 真实数据库', () => {
  let admin: { id: string; role: 'ADMIN' };
  let sales: FixtureActor;
  /** 含局部烫金和彩印两种款式的工单，在两条产品线各计 1。 */
  const expected = [
    { name: '局部烫金（通版现货）', count: 4 },
    { name: '彩印', count: 3 },
    { name: '专版烫金', count: 1 },
    { name: '寄样品', count: 1 },
    { name: '未分类', count: 1 },
  ];
  const byName = (rows: ReadonlyArray<{ name: string; count: number }>) => Object.fromEntries(rows.map((row) => [row.name, row.count]));

  beforeAll(async () => {
    admin = { id: (await createFixtureUser(`${prefix}_admin`, Role.ADMIN, '分析管理员')).id, role: 'ADMIN' };
    sales = await createFixtureUser(`${prefix}_sales`, Role.SALES, '产品线销售');
    const colorPrint = await db.product.findFirstOrThrow({ where: { category: 'COLOR_PRINT' }, select: { id: true } });
    async function submitted(routes: Array<[OrderItemPricingRoute, string?]>, purpose: OrderPurpose = 'STANDARD', status: 'SUBMITTED' | 'CANCELLED' = 'SUBMITTED') {
      await db.order.create({ data: {
        orderNo: `${prefix}-${randomUUID()}`, purpose, submitterId: sales.id, createdById: sales.id, submitterRole: 'SALES', settlementType: 'EXTERNAL_SALES',
        status, submittedAt, pricingMode: purpose === 'PROOF' ? 'MANUAL_TOTAL' : 'ITEMIZED', items: { create: routes.map(([pricingRoute, productId], index) => ({
          name: `款式${index + 1}`, sequence: index + 1, fig: index + 1, quantity: 1000, pricingRoute, productId,
          productStructure: 'STANDARD_ENVELOPE' as const, foilTechnique: 'FLAT' as const,
        })) },
      } });
    }
    await submitted([['STOCK_BLANK']]);
    await submitted([['STOCK_BLANK'], ['STOCK_BLANK']]);
    await submitted([['STOCK_BLANK']], 'PROOF');
    await submitted([['CUSTOM_SINGLE_FLAT_FOIL']]);
    await submitted([['COLOR_PRINT', colorPrint.id]]);
    // 历史款式没有类型，按产品分类归入同名产品线。
    await submitted([['MANUAL_QUOTE', colorPrint.id]]);
    await submitted([['MANUAL_QUOTE']], 'SAMPLE_SHIPMENT');
    await submitted([['MANUAL_QUOTE']]);
    await submitted([['STOCK_BLANK'], ['COLOR_PRINT', colorPrint.id]]);
    await submitted([['STOCK_BLANK']], 'STANDARD', 'CANCELLED');
  });

  it('页面和 CSV 按款式类型归类，寄样单独列出，含两种产品线的工单分别计入', async () => {
    const filters = parseAnalyticsFilters({ view: 'overview', from: '2026-02-01', to: '2026-02-28', sales: sales.id });
    const overview = await getAnalyticsOverview(admin, filters);
    expect(overview.metrics[0]!.value).toBe('9');
    expect(byName(overview.distribution)).toEqual(byName(expected));

    const report = await getAnalyticsReport(admin, filters, true);
    const table = report.tables.find((row) => row.title === '产品线分布')!;
    expect(report.metrics[0]!.value).toBe('9');
    expect(table.rows.map((row) => [row[0]!.value, Number(row[1]!.value)])).toEqual(overview.distribution.map((row) => [row.name, row.count]));
    const csv = analyticsCsv(report, filters);
    for (const row of expected) expect(csv).toContain(`"${row.name}","${row.count}"`);
    expect(table.note).toBe('同一工单可属于多条产品线，各组不可相加。');
  });

  it('按月汇总与同月全部销售的页面、CSV 数量一致', async () => {
    const filters = parseAnalyticsFilters({ view: 'overview', from: '2026-02-01', to: '2026-02-28' });
    const monthly = (await getCategoryDistribution(new Date('2026-02-20T04:00:00Z'))).map((row) => ({ name: row.category, count: row.orderCount }));
    for (const row of expected) expect(byName(monthly)[row.name]).toBeGreaterThanOrEqual(row.count);
    expect((await getAnalyticsOverview(admin, filters)).distribution.map(({ name, count }) => ({ name, count }))).toEqual(monthly);
    const table = (await getAnalyticsReport(admin, filters, true)).tables.find((row) => row.title === '产品线分布')!;
    expect(table.rows.map((row) => ({ name: row[0]!.value, count: Number(row[1]!.value) }))).toEqual(monthly);
  });
});

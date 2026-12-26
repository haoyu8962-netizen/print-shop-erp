import { describe, expect, it, vi } from 'vitest';
import Decimal from 'decimal.js';
vi.mock('server-only', () => ({}));
vi.mock('@/lib/db', () => ({ db: {} }));
import { parseAnalyticsFilters, analyticsRange, analyticsPeriod, analyticsUrl } from '../filters';
import { orderReport, categoryGroups, paginateTable } from '../reports';
import { analyticsCsv } from '../export';
import { orderWhere, assertAnalyticsActor, checkRecordLimit, type AnalyticsOrder } from '../queries';
const date = new Date('2026-10-02T17:00:00Z');
const filters = parseAnalyticsFilters({ view: 'orders' }, date);
function order(overrides: Partial<AnalyticsOrder> = {}): AnalyticsOrder {
  return { id: 'a', orderNo: 'A', customName: null, customerRef: '=HYPERLINK("bad")', submittedAt: date, status: 'COMPLETED', kind: 'STANDARD', sourceOrderId: null, billingMode: 'CHARGE', pricingStatus: 'CONFIRMED', processingAmount: new Decimal('0.10'), packagingAmount: new Decimal('0.05'), settledFee: null, settledAt: null, submitter: { id: 'sale', displayName: '甲', role: 'SALES' }, items: [], customerCharges: [], agentMonthlyBillItem: null, ...overrides } as AnalyticsOrder;
}
describe('analytics filters and scope', () => {
  it('uses Shanghai midnight, inclusive end dates and month/year rollover', () => {
    expect(filters.from).toBe('2026-10-01'); expect(filters.to).toBe('2026-10-03');
    expect(analyticsRange(filters)).toEqual({ gte: new Date('2026-09-30T16:00Z'), lt: new Date('2026-10-03T16:00Z') });
    expect(analyticsPeriod('previous', new Date('2026-01-01T01:00Z'))).toEqual({ from: '2025-12-01', to: '2025-12-31' });
  });
  it.each([{ from: '2026-02-30' }, { from: '2026-10-04', to: '2026-10-03' }, { from: '2025-01-01', to: '2026-01-02' }, { view: 'x' }, { sales: ['a', 'b'] }, { page: '0' }, { inventoryKind: 'x' }])('rejects invalid input %j', params => expect(() => parseAnalyticsFilters(params, date)).toThrow());
  it('供应商全称与往来方名称共用 128 字上限，采购汇总生成的链接能原样打开', () => {
    const inventory = parseAnalyticsFilters({ view: 'inventory' }, date);
    for (const length of [121, 128]) {
      const supplier = '供'.repeat(length);
      const opened = parseAnalyticsFilters(Object.fromEntries(new URL(analyticsUrl(inventory, { supplier }), 'https://test').searchParams), date);
      expect(opened.supplier).toBe(supplier);
    }
    expect(() => parseAnalyticsFilters({ view: 'inventory', supplier: '供'.repeat(129) }, date)).toThrow('筛选条件无效');
  });
  it('drops unsupported dimensions and preserves only meaningful view transitions', () => {
    expect(parseAnalyticsFilters({ view: 'inventory', sales: 's', customer: 'c' }, date)).toMatchObject({ sales: '', customer: '' });
    const url = new URL(analyticsUrl({ ...filters, customer: '甲', page: 3 }, { view: 'costs' }), 'https://test');
    expect(url.searchParams.get('customer')).toBeNull(); expect(url.searchParams.get('page')).toBeNull();
    expect(orderWhere({ ...filters, paper: '纸', craft: 'FULL' })).toMatchObject({ status: { not: 'CANCELLED' }, items: { some: { paperType: { in: ['纸'] } } } });
    expect(orderWhere(filters, true).status).toBeUndefined();
  });
  it('blocks non-admin reads and never silently truncates totals', () => {
    expect(() => assertAnalyticsActor({ id: 's', role: 'SALES' })).toThrow();
    expect(() => checkRecordLimit(30001)).toThrow(); expect(() => checkRecordLimit(30000)).not.toThrow();
  });
});
describe('analytics money and reporting', () => {
  it('adds exact decimal amounts, avoids packaging double count and ignores waived charges', () => {
    const report = orderReport([order(), order({ id: 'b', processingAmount: new Decimal('0.20'), customerCharges: [{ amount: new Decimal('50'), status: 'WAIVED', category: { name: '作废' } }] })], filters, new Set(), true);
    expect(report.metrics[1].value).toBe('0.30');
    expect(report.tables[3].rows).toEqual([[{ value: '加工费（含入袋）' }, { value: '0.30', format: 'money' }]]);
    expect(analyticsCsv(report, filters)).toContain("'=HYPERLINK");
  });
  it.each([null, { schemaVersion: 1, processingAmount: '999.00', charges: [] }])('preserves the known frozen total without substituting invalid/missing details: %j', snapshot => {
    const report = orderReport([order({ agentMonthlyBillItem: { bill: { id: 'b', status: 'CONFIRMED' }, settledFeeSnapshot: new Decimal('10'), settlementDetailSnapshot: snapshot, credits: [] } })], filters, new Set());
    expect(report.tables[3].rows).toEqual([[{ value: '已出账未分解' }, { value: '10.00', format: 'money' }]]); expect(report.tables[3].note).toContain('1 单');
  });
  it('labels estimates separately from confirmed customer fees', () => {
    const report = orderReport([order({ customerCharges: [{ amount: new Decimal('10'), status: 'ESTIMATED', category: { name: '运费' } }, { amount: new Decimal('20'), status: 'FINAL', category: { name: '运费' } }] })], filters, new Set());
    expect(report.tables[3].rows.map(row => row[0].value)).toContain('运费（预估）');
    expect(report.tables[3].rows.map(row => row[0].value)).toContain('运费');
  });
  it('款式待人工核价时加工费不当作零元，分项记为待核对', () => {
    const pending = order({
      pricingStatus: 'PENDING_ADMIN_CONFIRMATION', processingAmount: new Decimal('0'),
      customerCharges: [{ amount: new Decimal('55.30'), status: 'FINAL', category: { name: '运费' } }, { amount: new Decimal('5'), status: 'FINAL', category: { name: '纸箱费' } }],
    } as unknown as Partial<AnalyticsOrder>);
    const report = orderReport([pending], filters, new Set([pending.id]), true);
    expect(report.details.rows[0][4]).toEqual({ value: null, format: 'money' });
    expect(report.tables[3].note).toContain('1 单的分项待核对');
    expect(report.metrics[1].hint).toContain('1 单待核价');
    expect(analyticsCsv(report, filters)).toContain('"2026-10-03","待核对",');
  });
  it('加工费已核定为零元的工单照常显示零元', () => {
    const report = orderReport([order({ processingAmount: new Decimal('0') })], filters, new Set(), true);
    expect(report.details.rows[0][4]).toEqual({ value: '0.00', format: 'money' });
    expect(report.metrics[1].hint).toBe('含入袋加工费');
  });
  it('de-duplicates orders within categories and keeps cross-category counts explicit', () => {
    const items: AnalyticsOrder['items'] = [{ product: { category: 'CUSTOM_FLAT_FOIL' } }, { product: { category: 'CUSTOM_FLAT_FOIL' } }];
    expect(categoryGroups([order({ items })])[0].count).toBe(1);
  });
  it('完整导出十五万行款式，保留引号、公式防护和换行', () => {
    const row = [{ value: '=测试,"名称"' }, { value: '1', format: 'quantity' as const }];
    const report = orderReport([], filters, new Set());
    report.details = { title: '款式明细', columns: ['工单', '数量'], rows: Array(150_000).fill(row) };
    const csv = analyticsCsv(report, { ...filters, view: 'structure' });
    expect(csv.startsWith('\uFEFF')).toBe(true);
    const expected = '"\'=测试,""名称""","1"\r\n';
    expect(csv.endsWith(expected)).toBe(true);
    expect(csv.split(expected).length).toBe(150_001);
  });
  it('clamps pagination and full export contains every matching detail', () => {
    const table = { title: 'x', columns: ['x'], rows: Array.from({ length: 26 }, (_, i) => [{ value: String(i) }]) };
    expect(paginateTable(table, 99)).toMatchObject({ page: 2, pages: 2, total: 26, details: { rows: [[{ value: '25' }]] } });
    expect(paginateTable(table, 2, true).details.rows).toHaveLength(26);
  });
  it('纸张筛选同时认现行名称和库里的旧名称', () => {
    const where = orderWhere({ ...filters, paper: '160g冰白珠光纸' }) as { items: { some: { paperType: { in: string[] } } } };
    expect(where.items.some.paperType.in).toEqual(expect.arrayContaining(['160g冰白珠光纸', '160g冰白纸']));
    const stored = orderWhere({ ...filters, paper: '160g冰白纸' }) as { items: { some: { paperType: { in: string[] } } } };
    expect(stored.items.some.paperType.in).toEqual(expect.arrayContaining(['160g冰白珠光纸', '160g冰白纸']));
  });
});

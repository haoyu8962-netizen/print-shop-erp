import { describe, expect, it, vi } from 'vitest';
import Decimal from 'decimal.js';
vi.mock('server-only', () => ({}));
vi.mock('@/lib/db', () => ({ db: {} }));
import { parseAnalyticsFilters, analyticsRange, analyticsPeriod, analyticsUrl } from '../filters';
import { orderReport, structureReport, categoryGroups, paginateTable } from '../reports';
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
    const items = [{ id: '1', craft: 'FULL', crafts: ['FULL', 'legacy-print', 'legacy-full'], paperType: '纸', specification: 'A', quantity: 10, subtotal: new Decimal(1), product: { category: 'CUSTOM_FLAT_FOIL' } }, { id: '2', craft: 'FULL', crafts: [], paperType: '纸', specification: 'B', quantity: 20, subtotal: new Decimal(1), product: { category: 'CUSTOM_FLAT_FOIL' } }] as AnalyticsOrder['items'];
    expect(categoryGroups([order({ items })])[0].count).toBe(1);
    const report = structureReport([order({ items })], { ...filters, view: 'structure' }, new Map([['legacy-print', '特殊印刷'], ['legacy-full', '专版烫金']]));
    expect(report.details.rows[0][1].value).toBe('专版烫金、特殊印刷');
    expect(report.tables[0].rows.map(row => row.map(cell => cell.value))).toEqual([['专版烫金', '1', '30'], ['特殊印刷', '1', '10']]);
    expect(report.metrics[2].value).toBe('30'); expect(report.tables[0].rows[0][1].value).toBe('1');
  });
  it.each(['FULL', 'legacy-full'])('keeps equivalent craft drill-down %s consistent with de-duplicated groups', craft => {
    const items = [{ id: 'a', craft: 'FULL', crafts: ['legacy-full'], quantity: 10 }, { id: 'b', craft: null, crafts: ['legacy-full'], quantity: 5 }] as AnalyticsOrder['items'];
    const report = structureReport([order({ items })], { ...filters, view: 'structure', craft }, new Map([['legacy-full', '专版烫金']]));
    expect(report.metrics[2].value).toBe('15');
    expect(report.tables[0].rows).toHaveLength(1);
    expect(report.tables[0].rows[0].map(cell => cell.value)).toEqual(['专版烫金', '1', '15']);
    expect(report.tables[0].rows[0][0].href).toContain('craft=FULL');
    expect(report.details.rows.map(row => row[1].value)).toEqual(['专版烫金', '专版烫金']);
  });
  it('clamps pagination and full export contains every matching detail', () => {
    const table = { title: 'x', columns: ['x'], rows: Array.from({ length: 26 }, (_, i) => [{ value: String(i) }]) };
    expect(paginateTable(table, 99)).toMatchObject({ page: 2, pages: 2, total: 26, details: { rows: [[{ value: '25' }]] } });
    expect(paginateTable(table, 2, true).details.rows).toHaveLength(26);
  });
  it('款式明细很多时仍可生成完整 CSV', () => {
    const items = Array.from({ length: 20 }, (_, i) => ({ id: String(i), craft: 'FULL', crafts: [], paperType: '纸', specification: 'A', quantity: 1 })) as unknown as AnalyticsOrder['items'];
    const orders = Array.from({ length: 7500 }, (_, i) => order({ id: `o${i}`, orderNo: `N${i}`, items }));
    const structureFilters = { ...filters, view: 'structure' as const };
    const report = structureReport(orders, structureFilters, new Map(), true);
    expect(report.details.rows).toHaveLength(150000);
    const csv = analyticsCsv(report, structureFilters);
    expect(csv.split('\r\n').length).toBeGreaterThan(150000);
  });
  it('纸张筛选同时认现行名称和库里的旧名称', () => {
    const items = [{ id: '1', craft: null, crafts: [], paperType: '160g冰白纸', specification: 'A', quantity: 5 }, { id: '2', craft: null, crafts: [], paperType: '铜版纸', specification: 'A', quantity: 7 }] as unknown as AnalyticsOrder['items'];
    for (const paper of ['160g冰白珠光纸', '160g冰白纸']) {
      const report = structureReport([order({ items })], { ...filters, view: 'structure', paper }, new Map());
      expect(report.metrics[1].value).toBe('1');
      expect(report.details.rows.map(row => row[2].value)).toEqual(['160g冰白珠光纸']);
    }
    const where = orderWhere({ ...filters, paper: '160g冰白珠光纸' }) as { items: { some: { paperType: { in: string[] } } } };
    expect(where.items.some.paperType.in).toEqual(expect.arrayContaining(['160g冰白珠光纸', '160g冰白纸']));
    const stored = orderWhere({ ...filters, paper: '160g冰白纸' }) as { items: { some: { paperType: { in: string[] } } } };
    expect(stored.items.some.paperType.in).toEqual(expect.arrayContaining(['160g冰白珠光纸', '160g冰白纸']));
  });
  it('纸张分布按现行名称合并，每行的单数和数量等于点开后的结果', () => {
    const papers: Array<[string | null, number]> = [
      ['160g杂色珠光', 100], ['160g杂色珠光纸', 50], ['160g珠光闪红', 30], ['160g珠光暗红', 20],
      ['160g冰白纸', 10], ['230g金葱/红卡', 8], ['230g金葱纸/红卡纸', 4], ['红卡盒', 3], ['红卡纸盒', 2], [null, 1],
    ];
    const orders = papers.map(([paperType, quantity], i) => order({ id: `p${i}`, items: [{ id: `i${i}`, craft: null, crafts: [], paperType, specification: 'A', quantity }] as unknown as AnalyticsOrder['items'] }));
    const all = { ...filters, view: 'structure' as const };
    const rows = structureReport(orders, all, new Map(), true).tables[1].rows;
    expect(rows.map(row => row.map(cell => cell.value))).toEqual([
      ['160g杂色珠光纸', '2', '150'], ['160g暗红珠光纸', '2', '50'], ['230g金葱纸/红卡纸', '2', '12'],
      ['160g冰白珠光纸', '1', '10'], ['红卡盒', '1', '3'], ['红卡纸盒', '1', '2'], ['未填写', '1', '1'],
    ]);
    for (const [paper, count, quantity] of rows) {
      if (!paper.href) continue;
      const opened = parseAnalyticsFilters(Object.fromEntries(new URL(paper.href, 'https://test').searchParams), date);
      const accepted = (orderWhere(opened) as { items: { some: { paperType: { in: string[] } } } }).items.some.paperType.in;
      const report = structureReport(orders.filter(row => row.items.some(item => accepted.includes(item.paperType ?? ''))), opened, new Map(), true);
      expect([report.metrics[0].value, report.metrics[2].value]).toEqual([count.value, quantity.value]);
      expect(report.tables[1].rows.map(row => row.map(cell => cell.value))).toEqual([[paper.value, count.value, quantity.value]]);
      expect(new Set(report.details.rows.map(row => row[2].value))).toEqual(new Set([paper.value]));
    }
  });
  it('按旧名称筛选时，导出的筛选条件、纸张分布和款式明细都写现行名称', () => {
    const items = [{ id: '1', craft: null, crafts: [], paperType: '160g冰白纸', specification: 'A', quantity: 5 }] as unknown as AnalyticsOrder['items'];
    const opened = parseAnalyticsFilters({ view: 'structure', paper: '160g冰白纸' }, date);
    const csv = analyticsCsv(structureReport([order({ items })], opened, new Map(), true), opened);
    expect(csv).not.toContain('冰白纸');
    expect(csv.split('160g冰白珠光纸')).toHaveLength(4);
  });
});

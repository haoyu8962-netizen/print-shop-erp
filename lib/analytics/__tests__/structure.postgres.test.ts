import { randomUUID } from 'node:crypto';
import { expect, vi } from 'vitest';
import type { Prisma } from '@/generated/prisma/client';
import { postgres } from '@/tests/regression/isolated-postgres';
import { analyticsCsv } from '../export';
import { parseAnalyticsFilters } from '../filters';
import { readStructureCsv, readStructureReport } from '../structure';

vi.mock('server-only', () => ({}));

async function fixture(tx: Prisma.TransactionClient) {
  const prefix = randomUUID();
  const sales = prefix + '_sales', admin = prefix + '_admin';
  await tx.user.createMany({ data: [
    { id: sales, username: sales, displayName: '测试销售', role: 'SALES', password: 'not-a-login-hash' },
    { id: admin, username: admin, displayName: '测试管理员', role: 'ADMIN', password: 'not-a-login-hash' },
  ] });
  const full = await tx.craft.findUnique({ where: { name: '专版烫金' } }) ??
    await tx.craft.create({ data: { name: '专版烫金', code: prefix } });
  const other = await tx.craft.create({ data: { name: '特殊印刷' + prefix, code: prefix + '_2' } });
  const common = {
    createdById: admin, submittedAt: new Date('2026-09-30T16:00:00Z'), customerRef: '客户甲',
    status: 'COMPLETED', processingAmount: '0',
  } as const;
  const original = await tx.order.create({ data: {
    ...common, submitterId: sales, submitterRole: 'SALES', settlementType: 'EXTERNAL_SALES',
    orderNo: prefix + '_original', customName: '=测试,"原单"',
  } });
  const redo = { ...common, submitterId: admin, submitterRole: 'ADMIN', sourceOrderId: original.id,
    kind: 'REWORK', settlementType: 'NO_CHARGE', billingMode: 'NO_CHARGE', customName: '重做' } as const;
  const rework = await tx.order.create({ data: { ...redo, orderNo: prefix + '_rework' } });
  const cancelled = await tx.order.create({ data: { ...redo, orderNo: prefix + '_cancelled', status: 'CANCELLED' } });
  const later = await tx.order.create({ data: { ...redo, orderNo: prefix + '_later', submittedAt: new Date('2026-10-01T16:00:00Z') } });
  const item = {
    name: '款式', pricingRoute: 'CUSTOM_SINGLE_FLAT_FOIL', productStructure: 'STANDARD_ENVELOPE',
    foilTechnique: 'FLAT', paperType: '纸', specification: 'A', craft: 'FULL', quantity: 10,
  } as const;
  await tx.orderItem.createMany({ data: [
    { ...item, orderId: original.id, sequence: 1, crafts: ['FULL', other.id, full.id] },
    { ...item, orderId: original.id, sequence: 2, crafts: [], specification: 'B', quantity: 20 },
    { ...item, orderId: rework.id, sequence: 1, crafts: [full.id], craft: null, quantity: 5 },
    { ...item, orderId: rework.id, sequence: 2, crafts: [], craft: null, paperType: null, specification: null, quantity: 7 },
    { ...item, orderId: cancelled.id, sequence: 1, crafts: [] },
    { ...item, orderId: later.id, sequence: 1, crafts: [] },
  ] });
  const filters = parseAnalyticsFilters({ from: '2026-10-01', to: '2026-10-01', view: 'structure', sales });
  return { original, full, other, item, filters, common };
}

postgres('纸张按现行名称分组，点击分组、按旧名称筛选和导出得到相同的明细与合计', async () => {
  const { db } = await import('@/lib/db');
  const rollback = new Error('撤销验证数据');
  await expect(db.$transaction(async tx => {
    const { original, common, item, filters } = await fixture(tx);
    const papers: Array<[string | null, number]> = [
      ['160g杂色珠光', 100], ['160g杂色珠光纸', 50], ['160g珠光闪红', 30], ['160g珠光暗红', 20],
      ['160g冰白纸', 10], ['230g金葱/红卡', 8], ['230g金葱纸/红卡纸', 4], ['红卡盒', 3], ['红卡纸盒', 2], [null, 1],
    ];
    const scope = { ...filters, customer: '纸张复核' };
    for (const [paperType, quantity] of papers) {
      await tx.order.create({ data: {
        ...common, customerRef: scope.customer, submitterId: original.submitterId, submitterRole: 'SALES',
        settlementType: 'EXTERNAL_SALES', orderNo: randomUUID(),
        items: { create: [{ ...item, sequence: 1, paperType, quantity, crafts: [] }] },
      } });
    }
    const rows = (await readStructureReport(tx, scope, true)).tables[1].rows;
    expect(rows.map(row => row.map(cell => cell.value))).toEqual([
      ['160g杂色珠光纸', '2', '150'], ['160g暗红珠光纸', '2', '50'], ['230g金葱纸/红卡纸', '2', '12'],
      ['160g冰白珠光纸', '1', '10'], ['红卡盒', '1', '3'], ['红卡纸盒', '1', '2'], ['未填写', '1', '1'],
    ]);
    for (const [paper, count, quantity] of rows) {
      if (!paper.href) continue;
      const opened = parseAnalyticsFilters(Object.fromEntries(new URL(paper.href, 'https://test').searchParams));
      const report = await readStructureReport(tx, opened, true);
      expect([report.metrics[0].value, report.metrics[2].value]).toEqual([count.value, quantity.value]);
      expect(report.tables[1].rows.map(row => row.map(cell => cell.value))).toEqual([[paper.value, count.value, quantity.value]]);
      expect(new Set(report.details.rows.map(row => row[2].value))).toEqual(new Set([paper.value]));
    }
    for (const paper of ['160g冰白珠光纸', '160g冰白纸']) {
      const opened = parseAnalyticsFilters({ view: 'structure', from: scope.from, to: scope.to, sales: scope.sales, customer: scope.customer, paper });
      const report = await readStructureReport(tx, opened, false);
      expect(report.metrics[1].value).toBe('1');
      expect(report.details.rows.map(row => row[2].value)).toEqual(['160g冰白珠光纸']);
      const csv = await new Response(await readStructureCsv(tx, opened)).text();
      expect(csv).not.toContain('冰白纸');
      expect(csv.split('160g冰白珠光纸')).toHaveLength(4);
    }
    throw rollback;
  })).rejects.toBe(rollback);
});

postgres('按原单销售、上海日期和同款筛选，合并历史工艺并逐单去重', async () => {
  const { db } = await import('@/lib/db');
  const { readAnalyticsReport } = await import('../service');
  const rollback = new Error('撤销验证数据');
  await expect(db.$transaction(async tx => {
    const { filters, full, other } = await fixture(tx);
    const report = await readAnalyticsReport(tx, filters);
    expect(report.metrics.map(metric => metric.value)).toEqual(['2', '4', '42']);
    expect(report.tables[0].rows.map(row => row.map(cell => cell.value))).toEqual([
      ['专版烫金', '2', '35'], [other.name, '1', '10'], ['未填写', '1', '7'],
    ]);
    expect(report.tables[1].rows.map(row => row.map(cell => cell.value))).toEqual([
      ['纸', '2', '35'], ['未填写', '1', '7'],
    ]);
    const original = await readAnalyticsReport(tx, { ...filters, q: '原单' });
    expect(original.details.rows[0][1].value).toBe('专版烫金、' + other.name);
    expect(original.tables[0].rows[0].map(cell => cell.value)).toEqual(['专版烫金', '1', '30']);
    for (const craft of ['FULL', full.id]) {
      const selected = await readAnalyticsReport(tx, { ...filters, craft, paper: '纸', customer: '客户甲' });
      expect(selected.metrics.map(metric => metric.value)).toEqual(['2', '3', '35']);
      expect(selected.tables[0].rows[0][0].href).toContain('craft=FULL');
      expect(selected.details.rows.map(row => row[1].value)).toEqual(expect.arrayContaining(['专版烫金', '专版烫金、' + other.name]));
    }
    for (const change of [{ customer: '客户乙' }, { sales: '其他销售' }, { craft: other.id, q: '重做' }]) {
      const empty = await readAnalyticsReport(tx, { ...filters, ...change });
      expect(empty.metrics.map(metric => metric.value)).toEqual(['0', '0', '0']);
      expect(empty.details.rows).toHaveLength(0);
    }
    throw rollback;
  })).rejects.toBe(rollback);
});

postgres('页面提供分组总数和当前页，下载包含全部明细及分组，保留同一套 CSV 转义', async () => {
  const { db } = await import('@/lib/db');
  const { readAnalyticsReport } = await import('../service');
  const rollback = new Error('撤销验证数据');
  await expect(db.$transaction(async tx => {
    const { original, item, filters } = await fixture(tx);
    await tx.orderItem.createMany({ data: Array.from({ length: 26 }, (_, index) => ({
      ...item, orderId: original.id, sequence: index + 3, crafts: [], specification: '尺寸' + index,
    })) });
    const selected = { ...filters, page: 99, q: '原单', craft: 'FULL' };
    const page = await readAnalyticsReport(tx, selected);
    expect(page).toMatchObject({ total: 28, page: 2, pages: 2 });
    expect(page.details.rows.map(row => row[3].value)).toEqual(['尺寸23', '尺寸24', '尺寸25']);
    expect(page.tables[2].totalRows).toBe(28);
    expect(page.tables[2].rows).toHaveLength(20);
    const full = await readAnalyticsReport(tx, selected, true);
    expect(full.tables[2].rows).toHaveLength(28);
    expect(full.details.rows).toHaveLength(28);
    const blob = await new Response(await readStructureCsv(tx, selected)).blob();
    const bytes = new Uint8Array(await blob.arrayBuffer());
    expect([...bytes.slice(0, 3)]).toEqual([239, 187, 191]);
    expect(Buffer.from(bytes).toString('utf8')).toBe(analyticsCsv(full, selected));
    expect((await blob.text()).split('"\'=测试,""原单"""')).toHaveLength(29);
    throw rollback;
  })).rejects.toBe(rollback);
});

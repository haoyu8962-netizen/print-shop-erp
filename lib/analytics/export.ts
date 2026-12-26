import Decimal from 'decimal.js';
import { csvDecimal, csvDocument, csvRecord, type CsvCell } from '@/lib/export/csv';
import { ANALYTICS_VIEWS, type AnalyticsFilters } from './filters';
import type { AnalyticsCell, AnalyticsReport, AnalyticsTable } from './types';

function cell(value: AnalyticsCell): CsvCell {
  if (value.value === null) return value.format ? '待核对' : '未填写';
  if (value.format === 'money') return csvDecimal(value.value);
  if (value.format === 'price') return new Decimal(value.value).toFixed(4);
  return value.value;
}

function* reportRows(report: AnalyticsReport, filters: AnalyticsFilters, extra: AnalyticsTable[]): Generator<CsvCell[]> {
  yield [ANALYTICS_VIEWS[filters.view]];
  yield ['开始日期', filters.from, '结束日期', filters.to, '时区', 'Asia/Shanghai'];
  yield ['销售', filters.sales, '客户', filters.customer, '工艺', filters.craft, '纸张', filters.paper, '供应商', filters.supplier, '关键词', filters.q];
  yield [];
  yield ['指标', '数值', '口径'];
  for (const metric of report.metrics) yield [metric.label, cell(metric), metric.hint ?? ''];
  for (const note of report.notes) yield ['说明', note];
  for (const table of [...report.tables, report.details, ...extra]) {
    yield [];
    yield [table.title];
    if (table.note) yield ['说明', table.note];
    yield table.columns;
    for (const row of table.rows) yield row.map(cell);
  }
}

export function analyticsCsv(report: AnalyticsReport, filters: AnalyticsFilters, extra: AnalyticsTable[] = []) {
  return csvDocument(reportRows(report, filters, extra));
}

export function analyticsCsvBatch(rows: AnalyticsCell[][]) {
  return rows.map(row => csvRecord(row.map(cell))).join('');
}

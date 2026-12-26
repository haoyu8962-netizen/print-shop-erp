import 'server-only';
import { pipeline } from 'node:stream/promises';
import { createGzip } from 'node:zlib';
import { paperDisplayLabel } from '@/lib/rules/paper-label';
import { ANALYTICS_CRAFT_LABELS, canonicalAnalyticsCraft } from './crafts';
import { analyticsCsv, analyticsCsvBatch } from './export';
import { ANALYTICS_PAGE_SIZE, AnalyticsInputError, analyticsUrl, type AnalyticsFilters } from './filters';
import type { AnalyticsTx } from './queries';
import { AnalyticsCapacityError } from './structure-queue';
import {
  structureBatches, structurePage, structureSource, type StructureDimension, type StructureItem,
} from './structure-source';
import { quantityCell, textCell, type AnalyticsReport, type AnalyticsTable } from './types';

const CSV_MAX_BYTES = 64 * 1024 * 1024;
const labels = { craft: '工艺', paper: '纸张', specification: '规格' };

async function prepareStructure(tx: AnalyticsTx, filters: AnalyticsFilters, all: boolean) {
  const { names, summary, groups, detail } = await structureSource(tx, filters, all);
  const total = Number(summary.count);
  const pages = Math.max(1, Math.ceil(total / ANALYTICS_PAGE_SIZE));
  const page = Math.min(filters.page, pages);
  const craftLabel = (key: string) => names.get(key) ?? ANALYTICS_CRAFT_LABELS[key] ?? '历史工艺';

  function rollup(dimension: StructureDimension): AnalyticsTable {
    const matching = groups.filter(row => row.dimension === dimension);
    return {
      title: labels[dimension] + '分布', columns: [labels[dimension], '工单数', '数量'],
      totalRows: Number(matching[0]?.count ?? 0),
      rows: matching.map(({ key, orders, quantity }) => {
        const label = dimension === 'craft' ? craftLabel(key) : key;
        const href = key && dimension !== 'specification' ? analyticsUrl(filters, { [dimension]: key, page: 1 }) : undefined;
        return [textCell(key ? label : '未填写', href), quantityCell(String(orders)), quantityCell(String(quantity))];
      }),
      note: '同一工单可能包含多种工艺、纸张或规格，各组工单数和数量不可相加。',
    };
  }

  function row(item: StructureItem) {
    const keys = new Set<string>();
    if (item.craft) keys.add(canonicalAnalyticsCraft(item.craft, names));
    for (const key of item.crafts ?? []) keys.add(canonicalAnalyticsCraft(key, names));
    return [
      textCell(item.customName || item.orderNo, `/orders/${item.orderId}`),
      textCell(Array.from(keys, craftLabel).join('、') || null),
      textCell(item.paperType ? paperDisplayLabel(item.paperType) : null), textCell(item.specification), quantityCell(String(item.quantity)),
    ];
  }

  const report: AnalyticsReport = {
    metrics: [
      { label: '涉及工单', ...quantityCell(String(summary.orders)) },
      { label: '款式明细', ...quantityCell(String(total)) },
      { label: '订购数量', ...quantityCell(String(summary.quantity)) },
    ],
    tables: [rollup('craft'), rollup('paper'), rollup('specification')],
    details: { title: '款式明细', columns: ['工单', '工艺', '纸张', '规格', '订购数量'], rows: [] },
    notes: ['数量为订单订购数量。同款多道工艺不重复算作工厂产量。'],
    total, pages, page,
  };
  return { report, detail, row };
}

export async function readStructureReport(tx: AnalyticsTx, filters: AnalyticsFilters, all: boolean) {
  const { report, detail, row } = await prepareStructure(tx, filters, all);
  if (!all) {
    report.details.rows = (await structurePage(tx, detail, report.page)).map(row);
  } else {
    for await (const batch of structureBatches(tx, detail)) {
      for (const item of batch) report.details.rows.push(row(item));
    }
  }
  return report;
}

/** 事务内分批压缩并核对完整性，下载时按需还原 CSV，慢速传输不占用数据库连接。 */
export async function readStructureCsv(tx: AnalyticsTx, filters: AnalyticsFilters, signal?: AbortSignal) {
  if (signal?.aborted) throw new AnalyticsCapacityError();
  const { report, detail, row } = await prepareStructure(tx, filters, true);
  let bytes = 0;
  function encode(text: string) {
    const part = Buffer.from(text);
    bytes += part.length;
    if (bytes > CSV_MAX_BYTES) {
      throw new AnalyticsInputError('导出文件超过 64 MiB，请缩短日期范围或增加筛选条件。');
    }
    return part;
  }
  async function* contents() {
    if (signal?.aborted) throw new AnalyticsCapacityError();
    yield encode(analyticsCsv(report, filters));
    let count = 0;
    for await (const batch of structureBatches(tx, detail)) {
      if (signal?.aborted) throw new AnalyticsCapacityError();
      yield encode(analyticsCsvBatch(batch.map(row)));
      count += batch.length;
    }
    if (count !== report.total) throw new Error('导出款式数量与汇总不一致');
  }
  const parts: Uint8Array<ArrayBuffer>[] = [];
  await pipeline(contents(), createGzip({ level: 1 }), async output => {
    for await (const chunk of output) parts.push(chunk);
  });
  return new Blob(parts).stream().pipeThrough(new DecompressionStream('gzip'));
}

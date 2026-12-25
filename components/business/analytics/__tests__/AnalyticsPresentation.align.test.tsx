import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { moneyCell, quantityCell, textCell, type AnalyticsReport } from '@/lib/analytics/types';
import { parseAnalyticsFilters } from '@/lib/analytics/filters';
import { AnalyticsReportContent } from '../AnalyticsPresentation';

function headers(report: Pick<AnalyticsReport, 'details'>) {
  const html = renderToStaticMarkup(<AnalyticsReportContent
    report={{ metrics: [], tables: [], notes: [], total: 1, page: 1, pages: 1, ...report }}
    filters={parseAnalyticsFilters({})} />);
  return Object.fromEntries([...html.matchAll(/<th[^>]*class="([^"]*)"[^>]*>([^<]*)<\/th>/g)]
    .map(match => [match[2], match[1]!.split(' ').includes('text-right')]));
}

describe('经营分析明细对齐', () => {
  it('只按数据格式右对齐，纯数字客户名仍为文本，全空金额仍右对齐', () => {
    expect(headers({ details: { title: '工单明细', columns: ['客户', '加工费', '数量'],
      rows: [[textCell('001'), moneyCell(null), quantityCell('5')]] } }))
      .toEqual({ 客户: false, 加工费: true, 数量: true });
  });
});

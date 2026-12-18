import type { ComponentProps } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/db', () => ({ db: {} }));
vi.mock('../AdminOrderWorkspaceList', () => ({
  AdminOrderWorkspaceList: () => <div data-testid="rich-list">富行列表</div>,
}));

import {
  AdminOrderWorkspace,
  adminSubmitterFilterParams,
  adminRejectedFilterParams,
} from '../AdminOrderWorkspace';
import {
  parseAdminOrderWorkspaceQuery,
  type AdminOrderWorkspaceQuery,
} from '@/lib/order/admin-workspace-query';

describe('AdminOrderWorkspace', () => {
  it('adds a rejected-order entry without classifying rejection as completed or retaining incompatible queue filters', () => {
    const query = parseAdminOrderWorkspaceQuery({ queue: 'done', signal: 'pending-change', unbilled: 'yes', q: '客户甲', page: '4' }).query;
    const params = adminRejectedFilterParams(query);
    expect(params).toMatchObject({ queue: 'all', status: 'REJECTED', q: '客户甲' });
    expect(params.signal).toBeUndefined();
    expect(params.unbilled).toBeUndefined();
    expect(params.page).toBeUndefined();
    const activeQuery = parseAdminOrderWorkspaceQuery({ queue: 'all', status: 'REJECTED', q: '客户甲' }).query;
    expect(adminRejectedFilterParams(activeQuery).status).toBeUndefined();
  });
  it('filters by the owning salesperson and resets pagination', () => {
    expect(adminSubmitterFilterParams({ id: 'sales-1', name: '业务员甲' })).toEqual({
      submitterId: 'sales-1', page: undefined,
    });
  });

  it('renders decision and receivable cards, six queues and the whole-result summary', () => {
    const query = parseAdminOrderWorkspaceQuery({}).query;
    const html = renderWorkspace(query);

    expect(html).toContain('data-slot="admin-order-workspace"');
    for (const label of [
      '待完善',
      '待核价',
      '待安排',
      '变更申请',
      '已暂停',
      '已逾期',
      '今日待发',
      '待办',
      '待打印',
      '生产中',
      '已发货',
      '已结算/取消',
      '全部',
      '已驳回 / 待补正',
    ]) {
      expect(html).toContain(label);
    }
    expect(html).toContain('搜工单号 / 名称 / 运单号');
    expect(html).toContain('按业务员筛选');
    expect(html).not.toContain('产品客户');
    expect(html).not.toContain('name="customerRef"');
    expect(html).toContain('12,345');
    expect(html).toContain('¥ 4,567.80');
    expect(html).toContain('（未计入：待核价 1 单、金额不完整 3 单、历史金额 2 单）');
    expect(html).toContain('待收款 · 2 张');
    expect(html).toContain('¥ 998.50');
    expect(html).toContain('仅未出账');
    expect(html).toContain('富行列表');
  });

  it('账单统计读取失败时待收款卡提示无法读取，不显示零元零张，仍链接到待收账单', () => {
    const query = parseAdminOrderWorkspaceQuery({}).query;
    const html = renderWorkspace(query, undefined, null);
    const card = /<a[^>]*href="\/owner\/agent-bills\?status=CONFIRMED"[^>]*>([\s\S]*?)<\/a>/.exec(html)?.[1] ?? '';
    expect(card).toContain('暂时无法读取');
    expect(card).toContain('待收款 · 刷新后重试');
    expect(card).not.toContain('¥');
    expect(card).not.toMatch(/\d+ 张/);
  });

  it('筛选选项读取失败时仍保留已应用的业务员和工艺线，可选「全部」清除', () => {
    const query = parseAdminOrderWorkspaceQuery({ queue: 'all', submitterId: 'sales-9', craftId: 'craft-9' }).query;
    const html = renderWorkspace(query, { submitters: [], workers: [], crafts: [] });
    expect(html).toContain('<option value="sales-9" selected="">当前所选业务员</option>');
    expect(html).toContain('<option value="craft-9" selected="">当前所选工艺线</option>');
    expect(html).toContain('<option value="">全部业务员</option>');
    expect(html).toContain('<option value="">全部工艺线</option>');
  });

  it('renders an old customer-filter bookmark exactly like the unfiltered workspace', () => {
    const bookmarked = parseAdminOrderWorkspaceQuery({
      queue: 'all',
      customerRef: '客户甲',
      customerPartyId: 'party-1',
      customerRefExact: '旧客户乙',
    });
    const current = parseAdminOrderWorkspaceQuery({ queue: 'all' });

    expect(bookmarked.issues).toEqual([]);
    const html = renderWorkspace(bookmarked.query);
    expect(html).toBe(renderWorkspace(current.query));
    for (const retired of ['customerRef', 'customerPartyId', 'customerRefExact', '客户甲', '旧客户乙', '产品客户']) {
      expect(html).not.toContain(retired);
    }
    // No filter survives the retired params, so there is nothing to clear.
    expect(html).not.toContain('清除筛选');
  });
});

function renderWorkspace(
  query: AdminOrderWorkspaceQuery,
  options = {
    submitters: [{ id: 'sales-1', label: '业务员甲' }],
    workers: [],
    crafts: [{ id: 'craft-1', label: '局部烫金' }],
  },
  billingStats: ComponentProps<typeof AdminOrderWorkspace>['billingStats'] = {
    receivableAmount: '998.50',
    receivableBillCount: 2,
    unbilledOrderCount: 3,
    draftBillCount: 1,
  },
) {
  return renderToStaticMarkup(
    <AdminOrderWorkspace
      query={query}
      issues={[]}
      options={options}
      billingStats={billingStats}
      exportControls={<span>导出工单</span>}
      selectedExportRequestKey="selected-export-request"
      data={{
        rows: [],
        total: 8,
        page: 1,
        pageSize: 20,
        pageCount: 1,
        counts: {
          queues: {
            todo: 3,
            print: 2,
            production: 4,
            shipped: 1,
            done: 2,
            all: 12,
          },
          signals: {
            'pending-quantity': 0, 'pending-confirmation': 2,
            'pending-pricing': 1,
            'pending-change': 1,
            'pending-release': 0,
            'on-hold': 1,
            overdue: 2,
            'due-today': 3,
          },
        },
        summary: {
          orderCount: 8,
          totalQuantity: 12345,
          effectiveFee: '4567.80',
          manualPricingCount: 1,
          incompleteFeeExcludedCount: 3,
          legacyFeeExcludedCount: 2,
        },
      }}
    />,
  );
}

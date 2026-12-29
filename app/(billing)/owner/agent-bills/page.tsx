import { getAgentBillDashboard } from '@/lib/agent-monthly-billing/dashboard-query';
import { BillDashboard } from '@/components/business/agent-monthly-billing/BillDashboard';
import { buildTableHref } from '@/lib/admin/table';
import { randomUUID } from 'node:crypto';
import Form from 'next/form';
import Link from 'next/link';
import { AgentMonthlyBillStatus } from '@/generated/prisma/enums';
import { requirePermission } from '@/lib/auth/permissions';
import { previousShanghaiMonth } from '@/lib/cron/schedule';
import { formatDateTimeShanghai } from '@/lib/format/dates';
import {
  getAgentMonthlyBillingStats,
  listAgentBillAccounts,
  listAgentMonthlyBills,
} from '@/lib/agent-monthly-billing/query';
import { listRecentAgentMonthlyBillExports } from '@/lib/agent-monthly-billing/export';
import { parseAgentBillFilters, type AgentBillSearchParams } from '@/lib/agent-monthly-billing/list-filter';
import { GenerateAgentMonthlyBillsForm } from '@/components/business/agent-monthly-billing/AgentMonthlyBillForms';
import { AgentMonthlyBillExportControls } from '@/components/business/agent-monthly-billing/AgentMonthlyBillExportControls';
import { Button, buttonVariants } from '@/components/ui/button';
import { AdminPagination } from '@/components/business/admin/AdminDataTable';
import {
  EmptyState,
  PageHeader,
  StatCard,
  StatGroup,
  StatusBadge,
  TableScrollArea, FilterClearLink } from '@/components/ui-business';
import { formatMoney, formatMoneyDelta } from '@/lib/dashboard/format';
import { AGENT_MONTHLY_BILL_STATUS_REGISTRY } from '@/lib/ui/status-registry';
import { Input } from '@/components/ui/input';
import { NativeSelect } from '@/components/ui/native-select';

export const metadata = { title: '外部销售月账单' };

type PageProps = { searchParams: Promise<AgentBillSearchParams> };

export default async function AgentMonthlyBillsPage({ searchParams }: PageProps) {
  const actor = await requirePermission('bill:view:all');
  const raw = await searchParams;
  const { period, status, agentUserId, page } = parseAgentBillFilters(raw);
  const [result, stats, accounts, recentExports, dashboard] = await Promise.all([
    listAgentMonthlyBills({ period, status, agentUserId, page }),
    getAgentMonthlyBillingStats(),
    listAgentBillAccounts(),
    listRecentAgentMonthlyBillExports(actor.id),
    getAgentBillDashboard(actor),
  ]);

  const hasFilter = Boolean(period || status || agentUserId);
  const latestClosedPeriod = previousShanghaiMonth();
  const generatePeriod = period && period <= latestClosedPeriod ? period : latestClosedPeriod;

  return (
    <div className="min-w-0 space-y-6">
      <PageHeader
        title="外部销售月账单"
        actions={
          <Link
            href="/owner/bills/archive"
            className={buttonVariants({ variant: 'outline' })}
          >
            历史账单归档
          </Link>
        }
      />

      <section aria-label="全部月账单汇总" className="space-y-3">
        <p className="text-sm text-muted-foreground">全部账期、全部外部销售，不含历史账单</p>
        <StatGroup className="sm:grid-cols-3">
          {[
            { label: '待收款', value: formatMoney(stats.receivableAmount), hint: `${stats.receivableBillCount} 张账单`, href: '/owner/agent-bills?status=CONFIRMED' },
            { label: '待确认', value: `${stats.draftBillCount} 张`, href: '/owner/agent-bills?status=DRAFT' },
            { label: '未出账已结算工单', value: `${stats.unbilledOrderCount} 单`, href: '/owner/agent-bills/unbilled' },
          ].map(({ href, ...card }) => (
            <Link key={href} href={href} className="min-w-0 rounded-xl focus-visible:outline-2 focus-visible:outline-ring">
              <StatCard {...card} className="h-full w-full hover:bg-muted" />
            </Link>
          ))}
        </StatGroup>
      </section>
      <BillDashboard data={dashboard} accounts={accounts} expanded={!hasFilter} />
      <section aria-labelledby="generate-agent-bills" className="rounded-xl border bg-card p-4 shadow-sm">
        <h2 id="generate-agent-bills" className="mb-3 text-base font-semibold">生成账单草稿</h2>
        <GenerateAgentMonthlyBillsForm key={generatePeriod} defaultPeriod={generatePeriod} />
        <p className="mt-2 text-xs text-muted-foreground">
          仅可选择已结束的月份。生成或更新全部外部销售该月的草稿账单，不受列表筛选影响。
        </p>
      </section>

      {/* next/form 软导航不重建非受控字段：key 取已应用查询，提交 / 清除 / 后退时按 URL 重建。 */}
      <Form id="agent-bill-filters" key={JSON.stringify([period ?? '', status ?? '', agentUserId ?? ''])} action="/owner/agent-bills" className="flex flex-wrap items-end gap-3 text-sm">
        <label className="space-y-1 text-xs text-muted-foreground">
          <span>账期</span>
          <Input
            name="period"
            type="month"
            defaultValue={period}
            className="block w-auto"
          />
        </label>
        <label className="space-y-1 text-xs text-muted-foreground">
          <span>状态</span>
          <NativeSelect
            name="status"
            defaultValue={status ?? ''}
            className="block w-auto"
          >
            <option value="">全部</option>
            {Object.values(AgentMonthlyBillStatus).map((value) => (
              <option key={value} value={value}>
                {AGENT_MONTHLY_BILL_STATUS_REGISTRY[value].label}
              </option>
            ))}
          </NativeSelect>
        </label>
        <label className="min-w-0 max-w-full basis-full space-y-1 text-xs text-muted-foreground sm:w-auto sm:basis-auto">
          <span>外部销售</span>
          <NativeSelect
            name="agentUserId"
            defaultValue={agentUserId ?? ''}
            className="block w-full min-w-0 max-w-full sm:min-w-44"
          >
            <option value="">全部</option>
            {accounts.map((account) => (
              <option key={account.id} value={account.id}>
                {account.displayName} ({account.username})
              </option>
            ))}
          </NativeSelect>
        </label>
        <Button type="submit" variant="outline">
          筛选
        </Button>
        {hasFilter ? (
          <FilterClearLink formId="agent-bill-filters"
            href="/owner/agent-bills"
            className={buttonVariants({ variant: 'ghost' })}
          >
            清除筛选
          </FilterClearLink>
        ) : null}
      </Form>

      <section aria-label="筛选结果汇总" className="flex flex-wrap items-baseline gap-x-6 gap-y-1 text-sm">
        <p>{hasFilter ? '当前筛选' : '全部'} {result.total} 张账单</p>
        <dl className="flex flex-wrap gap-x-6 gap-y-1 text-muted-foreground">
          <div className="flex gap-1.5"><dt>待收款</dt><dd className="tabular-nums text-foreground">{formatMoney(result.summary.CONFIRMED.amount)}</dd></div>
          <div className="flex gap-1.5"><dt>已结清</dt><dd className="tabular-nums text-foreground">{formatMoney(result.summary.PAID.amount)}</dd></div>
          <div className="flex gap-1.5"><dt>草稿（未计入待收款）</dt><dd className="tabular-nums text-foreground">{formatMoney(result.summary.DRAFT.amount)}</dd></div>
        </dl>
      </section>

      <AgentMonthlyBillExportControls
        requestKey={randomUUID()}
        filter={{
          ...(period ? { period } : {}),
          ...(status ? { status } : {}),
          ...(agentUserId ? { agentUserId } : {}),
        }}
        filteredTotal={result.total}
        recent={recentExports.map((item) => ({
          ...item,
          expiresAt: item.expiresAt.toISOString(),
          completedAt: item.completedAt?.toISOString() ?? null,
          createdAt: item.createdAt.toISOString(),
        }))}
      />

      {result.rows.length === 0 ? (
        <EmptyState title={hasFilter ? '当前筛选下暂无账单' : '暂无账单'} />
      ) : (
        <TableScrollArea
          label="外部销售月账单列表"
          className="min-w-0 max-w-full rounded-xl border bg-card shadow-sm"
        >
          <table className="w-full min-w-[48rem] whitespace-nowrap text-sm">
            <thead className="border-b bg-muted/40 text-xs text-muted-foreground">
              <tr>
                <th className="px-4 py-2 text-left">账期</th>
                <th className="px-4 py-2 text-left">外部销售</th>
                <th className="px-4 py-2 text-right">工单</th>
                <th className="px-4 py-2 text-right">工单合计</th>
                <th className="px-4 py-2 text-right">抵扣 / 补收</th>
                <th className="px-4 py-2 text-right">账单金额</th>
                <th className="px-4 py-2 text-center">状态</th>
                <th className="px-4 py-2 text-left">确认 / 结清</th>
                <th className="px-4 py-2 text-right">操作</th>
              </tr>
            </thead>
            <tbody className="divide-y">
              {result.rows.map((bill) => (
                <tr key={bill.id}>
                  <td className="px-4 py-3 font-sans tabular-nums">{bill.period}</td>
                  <td className="min-w-48 max-w-64 whitespace-normal px-4 py-3">
                    <div>{bill.agentDisplayNameSnapshot}</div>
                    <div className="text-xs text-muted-foreground">{bill.agentUsernameSnapshot}</div>
                  </td>
                  <td className="px-4 py-3 text-right font-sans tabular-nums">{bill._count.items}</td>
                  <td className="px-4 py-3 text-right font-sans tabular-nums">{formatMoney(bill.memberSubtotal)}</td>
                  <td className="px-4 py-3 text-right font-sans tabular-nums">{formatMoneyDelta(bill.adjustmentAmount)}</td>
                  <td className="px-4 py-3 text-right font-sans font-semibold tabular-nums">{formatMoney(bill.totalAmount)}</td>
                  <td className="px-4 py-3 text-center">
                    <StatusBadge
                      tone={AGENT_MONTHLY_BILL_STATUS_REGISTRY[bill.status].tone}
                      dot={AGENT_MONTHLY_BILL_STATUS_REGISTRY[bill.status].dot}
                    >
                      {AGENT_MONTHLY_BILL_STATUS_REGISTRY[bill.status].label}
                    </StatusBadge>
                  </td>
                  <td className="px-4 py-3 text-xs text-muted-foreground">
                    {bill.paidAt
                      ? `结清 ${formatDateTimeShanghai(bill.paidAt)}`
                      : bill.confirmedAt
                        ? `确认 ${formatDateTimeShanghai(bill.confirmedAt)}`
                        : '—'}
                  </td>
                  <td className="px-4 py-3 text-right">
                    <Link
                      href={buildTableHref(`/owner/agent-bills/${bill.id}`, {}, { returnTo: buildTableHref('/owner/agent-bills', {}, { period, status, agentUserId, page: result.page }) })}
                      className={buttonVariants({ size: 'sm', variant: 'outline' })}
                    >
                      详情
                    </Link>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </TableScrollArea>
      )}

      <AdminPagination
        basePath="/owner/agent-bills"
        page={result.page}
        pageCount={result.pageCount}
        total={result.total}
        queryParams={{ period, status, agentUserId }}
      />
    </div>
  );
}

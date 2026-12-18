import Decimal from 'decimal.js';
import Form from 'next/form';
import Link from 'next/link';
import { Calculator, Download, FileText } from 'lucide-react';
import { PieceworkSettlementStatus } from '@/generated/prisma/enums';
import { requirePermission } from '@/lib/auth/permissions';
import { parseStrictYmd } from '@/lib/auth/schemas';
import { yesterdayShanghai } from '@/lib/cron/schedule';
import { formatDateTimeShanghai } from '@/lib/format/dates';
import { formatMoney } from '@/lib/dashboard/format';
import { getPieceworkSettlementDay } from '@/lib/salary/piecework-settlement';
import { Button, buttonVariants } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Badge } from '@/components/ui/badge';
import { EmptyState, PageHeader, StatCard, TableScrollArea, ReceiptNotice, FilterClearLink } from '@/components/ui-business';
import { readReceipt } from '@/lib/admin/receipt';
import {
  LockPieceworkSettlementDayForm,
  LockPieceworkSettlementForm,
  MarkPieceworkSettlementPaidForm,
} from '@/components/business/salary/PieceworkSettlementActions';
import { NativeSelect } from '@/components/ui/native-select';

export const metadata = { title: '工序计件结算' };

type PageProps = {
  searchParams: Promise<{
    date?: string;
    status?: string;
    locked?: string;
    lockedCount?: string;
    paid?: string;
  }>;
};

export default async function PieceworkSettlementPage({
  searchParams,
}: PageProps) {
  await requirePermission('salary:view:all');
  const sp = await searchParams;
  const workDate =
    sp.date && parseStrictYmd(sp.date) ? sp.date : yesterdayShanghai();
  const status =
    sp.status === PieceworkSettlementStatus.LOCKED ||
    sp.status === PieceworkSettlementStatus.PAID
      ? sp.status
      : undefined;
  const data = await getPieceworkSettlementDay({ workDate, status });
  const returnQuery = new URLSearchParams({ date: workDate });
  if (status) returnQuery.set('status', status);
  const returnTo = `/owner/salary/piecework?${returnQuery.toString()}`;
  const lockedTotal = data.settlements.reduce(
    (sum, row) => sum.plus(row.payableAmount),
    new Decimal(0),
  );
  const unpaidTotal = data.settlements
    .filter((row) => row.status !== PieceworkSettlementStatus.PAID)
    .reduce((sum, row) => sum.plus(row.payableAmount), new Decimal(0));
  const alreadyLockedCount = data.candidates.filter((row) => row.settled).length;
  const lockableCount = data.candidates.length - alreadyLockedCount;

  return (
    <div className="space-y-6">
      <ReceiptNotice
        receipt={readReceipt(sp, ['locked', 'lockedCount', 'paid'])}
        messages={{
          locked: (name) => ({
            title: '计件结算已锁定',
            description: `${name} 的报工已结算。`,
          }),
          lockedCount: (value) => {
            const count = Number(value) || 0;
            return {
              tone: count > 0 ? 'success' : 'info',
              title: '当日结算处理完成',
              description: `${count > 0 ? `本次新锁定 ${count} 人。` : '本次没有新锁定的师傅。'}${
                alreadyLockedCount > 0 ? `另有 ${alreadyLockedCount} 人当日工资已锁定，仍有待补发或待核定的生产，请从列表进入工单处理。` : ''
              }`,
            };
          },
          paid: (name) => ({
            title: '已标记发放',
            description: `${name} 的计件工资已标记为已发放。`,
          }),
        }}
      />

      <PageHeader
        title="工序计件结算"
        actions={
          <div className="flex flex-wrap gap-2">
            <a
              href={`/api/salary/piecework-settlements/export?from=${workDate}&to=${workDate}${status ? `&status=${status}` : ''}`}
              className={buttonVariants({ variant: 'outline' })}
              download
            >
              <Download className="mr-2 size-4" />
              导出计件结算
            </a>
            <Link
              href="/owner/salary/daily"
              className={buttonVariants({ variant: 'ghost' })}
            >
              查看历史日薪
            </Link>
          </div>
        }
      />

      <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
        <StatCard
          label="已锁定记录"
          value={`${data.settlements.length} 条`}
          icon={FileText}
          tone="neutral"
          hint={`合计 ${formatMoney(lockedTotal)}`}
        />
        <StatCard
          label="未发放"
          value={formatMoney(unpaidTotal)}
          icon={Calculator}
          tone="warning"
        />
        <StatCard
          label="待结算师傅"
          value={`${lockableCount} 人`}
          icon={Calculator}
          tone={data.candidates.length > 0 ? 'warning' : 'neutral'}
          hint={alreadyLockedCount > 0 ? `另有 ${alreadyLockedCount} 人已锁定，仍有待办` : undefined}
        />
      </div>

      <FilterBar workDate={workDate} status={status} />

      {!status ? (
        <section className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h2 className="font-semibold">待锁定报工</h2>
              <p className="text-sm text-muted-foreground">含出勤日薪，以及只完成浮雕、激凸等非计件工艺的日薪。当天提成与日薪保底合并结算；全天请假且当天只有管理员代登记的，只计提成、不计日薪保底。</p>
            </div>
            <LockPieceworkSettlementDayForm
              key={workDate}
              workDate={workDate}
              candidateCount={lockableCount}
              returnTo={returnTo}
            />
          </div>
          {data.candidates.length === 0 ? (
            <EmptyState
              icon={FileText}
              title={`${workDate} 没有待锁定报工`}
            />
          ) : (
            <TableScrollArea label="待锁定报工明细" className="rounded-xl border bg-card shadow-sm">
              <table className="w-full min-w-[760px] text-sm">
                <thead className="border-b bg-muted/40 text-xs text-muted-foreground">
                  <tr>
                    <th className="px-4 py-2 text-left">报工人</th>
                    <th className="px-4 py-2 text-left">工序</th>
                    <th className="px-4 py-2 text-center">报工 / 工单</th>
                    <th className="px-4 py-2 text-right">待锁定金额</th>
                    <th className="relative px-4 py-2"><span className="sr-only">操作</span></th>
                  </tr>
                </thead>
                <tbody className="divide-y">
                  {data.candidates.map((row) => (
                    <tr key={row.reporterId}>
                      <td className="px-4 py-3">
                        <p className="font-medium">{row.reporterName}</p>
                        <p className="text-xs text-muted-foreground">
                          {row.username}
                        </p>
                      </td>
                      <td className="px-4 py-3 text-xs">
                        {Object.entries(row.operationCounts)
                          .map(([label, count]) => `${label} ${count}`)
                          .join(' · ')}
                      </td>
                      <td className="px-4 py-3 text-center font-sans tabular-nums">
                        {row.reportCount} / {row.orderCount}
                      </td>
                      <td className="px-4 py-3 text-right font-sans tabular-nums font-medium">
                        <span className="whitespace-nowrap">{row.reportCount || row.applies ? formatMoney(row.payableAmount) : row.obligations.every(item => item.status === 'WAGES_DUE') ? '待补发' : '待核定'}</span>
                        {row.applies && <p className="text-xs text-muted-foreground">提成 {formatMoney(row.reportAmount)} · 日薪补足 {formatMoney(row.adjustmentAmount)}</p>}
                        {row.minimumExclusion && <p className="text-xs text-muted-foreground">全天请假，代登记只计提成、不计日薪保底</p>}
                        {row.pendingPricing > 0 && <p className="text-sm text-warning-foreground">待补录提成 {row.pendingPricing} 笔</p>}
                        {row.obligations.map(item => <p key={item.id}><Link href={`/orders/${item.orderId}#production-job-${item.jobId}`} className="inline-flex min-h-11 items-center text-sm underline">{item.kind === 'SUPPLEMENT' ? '提成待补发' : item.status === 'WAGES_DUE' ? '工资待补发' : item.status === 'REQUESTED' ? '数量待核定' : '历史生产待核对'} · {item.orderName} · v{item.version}</Link></p>)}
                      </td>
                      <td className="px-4 py-3 text-right">
                        {row.settled && <p className="text-xs text-muted-foreground">当日工资已锁定</p>}
                        {!row.settled && !row.obligations.length && row.pendingPricing === 0 && <LockPieceworkSettlementForm
                          reporterId={row.reporterId}
                          reporterName={row.reporterName}
                          workDate={workDate}
                          reportCount={row.reportCount}
                          amount={row.payableAmount}
                          previewBasis={row.previewBasis}
                          returnTo={returnTo}
                        />}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </TableScrollArea>
          )}
        </section>
      ) : null}

      <section className="space-y-3">
        <h2 className="font-semibold">已锁定结算</h2>
        {data.settlements.length === 0 ? (
          <EmptyState
            icon={FileText}
            title={`${workDate} 暂无符合筛选的结算`}
          />
        ) : (
          <TableScrollArea label="已锁定计件结算" className="rounded-xl border bg-card shadow-sm">
            <table className="w-full min-w-[860px] text-sm">
              <thead className="border-b bg-muted/40 text-xs text-muted-foreground">
                <tr>
                  <th className="px-4 py-2 text-left">日期</th>
                  <th className="px-4 py-2 text-left">报工人</th>
                  <th className="px-4 py-2 text-center">明细</th>
                  <th className="px-4 py-2 text-right">报工金额</th>
                  <th className="px-4 py-2 text-right">应发</th>
                  <th className="px-4 py-2 text-center">状态</th>
                  <th className="px-4 py-2 text-left">时间</th>
                  <th className="relative px-4 py-2"><span className="sr-only">操作</span></th>
                </tr>
              </thead>
              <tbody className="divide-y">
                {data.settlements.map((row) => (
                  <tr key={row.id}>
                    <td className="px-4 py-3 font-sans tabular-nums">
                      {row.workDate}
                    </td>
                    <td className="px-4 py-3">
                      <p className="font-medium">{row.reporter.displayName}</p>
                      <p className="text-xs text-muted-foreground">
                        {row.reporter.username}
                      </p>
                    </td>
                    <td className="px-4 py-3 text-center font-sans tabular-nums">
                      {row._count.items + row._count.productionWages}
                    </td>
                    <td className="whitespace-nowrap px-4 py-3 text-right font-sans tabular-nums">
                      {formatMoney(row.reportAmount)}
                    </td>
                    <td className="whitespace-nowrap px-4 py-3 text-right font-sans tabular-nums font-medium">
                      {formatMoney(row.payableAmount)}
                    </td>
                    <td className="px-4 py-3 text-center">
                      <SettlementStatus status={row.status} />
                    </td>
                    <td className="px-4 py-3 text-xs text-muted-foreground">
                      {row.paidAt
                        ? `发放 ${formatDateTimeShanghai(row.paidAt)}`
                        : row.lockedAt
                          ? `锁定 ${formatDateTimeShanghai(row.lockedAt)}`
                          : '—'}
                    </td>
                    <td className="px-4 py-3 text-right">
                      <div className="flex justify-end gap-2">
                        <Link
                          href={`/owner/salary/piecework/${row.id}`}
                          className={buttonVariants({
                            size: 'sm',
                            variant: 'outline',
                          })}
                        >
                          核对明细
                        </Link>
                        {row.status === PieceworkSettlementStatus.LOCKED ? (
                          <MarkPieceworkSettlementPaidForm
                            settlementId={row.id}
                            reporterName={row.reporter.displayName}
                            workDate={row.workDate}
                            amount={String(row.payableAmount)}
                            returnTo={returnTo}
                          />
                        ) : null}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </TableScrollArea>
        )}
      </section>
    </div>
  );
}

function FilterBar({
  workDate,
  status,
}: {
  workDate: string;
  status?: PieceworkSettlementStatus;
}) {
  return (
    // next/form 软导航不重建非受控字段：key 取已应用查询，提交 / 清除 / 后退时按 URL 重建。
    <Form id="salary-piecework-filters" key={JSON.stringify([workDate, status ?? ''])} action="/owner/salary/piecework" className="flex flex-wrap items-end gap-3 rounded-xl border bg-card p-3 text-sm shadow-sm">
      <label className="space-y-1">
        <span className="block text-xs text-muted-foreground">结算日期</span>
        <Input
          type="date"
          name="date"
          defaultValue={workDate}
          className="block w-auto"
        />
      </label>
      <label className="space-y-1">
        <span className="block text-xs text-muted-foreground">状态</span>
        <NativeSelect
          className="w-auto"
          name="status"
          defaultValue={status ?? ''}
        >
          <option value="">全部</option>
          <option value={PieceworkSettlementStatus.LOCKED}>已锁定未发</option>
          <option value={PieceworkSettlementStatus.PAID}>已发放</option>
        </NativeSelect>
      </label>
      <Button type="submit" size="sm">
        筛选
      </Button>
      <FilterClearLink formId="salary-piecework-filters"
        href="/owner/salary/piecework"
        className={buttonVariants({ size: 'sm', variant: 'ghost' })}
      >
        清除筛选
      </FilterClearLink>
    </Form>
  );
}

function SettlementStatus({
  status,
}: {
  status: PieceworkSettlementStatus;
}) {
  if (status === PieceworkSettlementStatus.PAID) {
    return <Badge variant="secondary">已发放</Badge>;
  }
  if (status === PieceworkSettlementStatus.LOCKED) {
    return <Badge variant="outline">已锁定</Badge>;
  }
  return <Badge variant="outline">草稿</Badge>;
}

import Link from 'next/link';
import { ChevronRight } from 'lucide-react';
import { getSalaryIndexSummary } from '@/lib/salary/summary';
import { buttonVariants } from '@/components/ui/button';
import { MetaList, PageHeader, StatCard, StatGroup } from '@/components/ui-business';
import { requirePermission } from '@/lib/auth/permissions';
import { RULE_CENTER_HREFS } from '@/lib/navigation/rule-center';
import { formatMoney } from '@/lib/dashboard/format';

export const metadata = { title: '薪资总览' };

const ARCHIVE_ROW_CLASS =
  'flex min-h-14 min-w-0 items-center gap-3 px-4 py-3 hover:bg-muted/50 focus-visible:-outline-offset-2';

export default async function SalaryIndexPage() {
  // Page-level server-side authz (defense-in-depth: layout gate
  // doesn't re-run on soft navigation; lib read is unscoped global data).
  await requirePermission('salary:view:all');
  const s = await getSalaryIndexSummary();

  return (
    <div className="space-y-6">
      <PageHeader
        title="薪资总览"
        actions={
          <Link
            href={RULE_CENTER_HREFS.employeePay}
            className={buttonVariants({ variant: 'outline' })}
          >
            设置员工薪酬规则
          </Link>
        }
      />

      <section className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-base font-semibold">工序计件结算</h2>
          <Link
            href="/owner/salary/piecework"
            className={buttonVariants({ variant: 'outline' })}
          >
            查看工序计件结算
          </Link>
        </div>
        <StatGroup className="sm:grid-cols-3">
          <StatCard
            label="今日已锁定"
            value={`${s.pieceworkToday.count} 条`}
            hint={
              <MetaList>
                <>合计 {formatMoney(s.pieceworkToday.payableTotal)}</>
                <>按锁定时间，含以前工作日</>
              </MetaList>
            }
          />
          <StatCard
            label="今日未发"
            value={formatMoney(s.pieceworkToday.unpaidTotal)}
            hint="今天锁定、尚未发放的工资"
          />
          <StatCard
            label="累计未发（所有日期）"
            value={formatMoney(s.pieceworkUnpaidAllTime.payableTotal)}
            hint={`${s.pieceworkUnpaidAllTime.count} 条`}
          />
        </StatGroup>
      </section>

      <section className="space-y-3">
        <h2 className="text-base font-semibold">历史工资档案</h2>
        <ul className="divide-y overflow-hidden rounded-xl border bg-card shadow-sm">
          <li>
            <Link href="/owner/salary/daily" className={ARCHIVE_ROW_CLASS}>
              <span className="text-sm font-medium">历史日薪档案</span>
              <MetaList className="ml-auto text-sm tabular-nums">
                <>累计未发 {formatMoney(s.dailyUnpaidAllTime.actualTotal)}</>
                <>{s.dailyUnpaidAllTime.count} 条</>
              </MetaList>
              <ChevronRight aria-hidden className="size-4 shrink-0 text-muted-foreground" />
            </Link>
          </li>
          <li>
            <Link href="/owner/salary/hourly" className={ARCHIVE_ROW_CLASS}>
              <span className="text-sm font-medium">历史时薪档案</span>
              <ChevronRight aria-hidden className="ml-auto size-4 shrink-0 text-muted-foreground" />
            </Link>
          </li>
        </ul>
      </section>
    </div>
  );
}

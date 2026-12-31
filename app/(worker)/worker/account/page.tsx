import Link from 'next/link';
import { requireSession } from '@/lib/auth/session';
import { getReporterOperationTypeOrNull } from '@/lib/production/operation-portal';
import { resolveReporterPieceworkRate } from '@/lib/salary/piecework-rate-selection';
import { PieceworkPricingError } from '@/lib/salary/piecework-pricing';
import { db } from '@/lib/db';
import { databaseClockNow } from '@/lib/background-jobs/clock';
import { formatUnitPrice } from '@/lib/format/unit-price';
import { operationLabel } from '@/lib/production/operation-label';
import { LogoutButton } from '@/components/business/auth/LogoutButton';
import { WORKER_TYPE_LABELS } from '@/lib/auth/role-labels';
import { PageHeader } from '@/components/ui-business';
import { WorkerFactList } from '@/components/business/production/WorkerFactList';

export const metadata = { title: '我的账号' };
const RATE_UNITS = { PARTIAL: 'PER_PASS', FULL: 'PER_PIECE', PACKING: 'PER_BAG' } as const;
const UNIT_LABELS = { PARTIAL: '下', FULL: '个', PACKING: '袋' } as const;
export default async function WorkerAccountPage() {
  const { user } = await requireSession();
  const lane = await getReporterOperationTypeOrNull(user);
  let rate: Awaited<ReturnType<typeof resolveReporterPieceworkRate>> | null = null;
  let error = '';
  const workerLabel = user.workerType ? WORKER_TYPE_LABELS[user.workerType] : '师傅';
  if (lane) {
    try { rate = await resolveReporterPieceworkRate(db, user.id, lane, RATE_UNITS[lane], await databaseClockNow(db)); }
    catch (e) { if (!(e instanceof PieceworkPricingError)) throw e; error = e.message; }
  }
  const setupUnit = lane === 'FULL' ? '色' : '次';
  const hasFoilTiers = rate?.rule.smallOrderAmount != null && rate.rule.setupAmount != null;
  return (
    <div className="space-y-6">
      <PageHeader
        size="worker"
        title="我的账号"
        subtitle={<>
          <span className="block font-semibold text-foreground">{user.displayName}</span>
          <span className="block">{lane ? operationLabel(lane) : workerLabel}</span>
        </>}
      />
      {lane && (
        <section className="space-y-3 rounded-xl border bg-card p-4">
          <h2 className="font-semibold">当前适用工价</h2>
          {error ? <p role="status">{error}</p> : rate && (<>
            <WorkerFactList rows={[
              { label: '工价来源', value: `${rate.source === 'PERSONAL' ? '个人工价' : '统一工价'}，第 ${rate.book.version} 版` },
              { label: '计件单价', value: `${formatUnitPrice(rate.rule.amount.toString())}/${UNIT_LABELS[lane]}` },
              ...(rate.rule.smallOrderAmount != null && rate.rule.setupAmount != null ? [
                { label: '1–1000 个（含装版）', value: `${formatUnitPrice(rate.rule.smallOrderAmount.toString())}/${setupUnit}` },
                { label: '1001 个及以上装版费', value: `${formatUnitPrice(rate.rule.setupAmount.toString())}/${setupUnit}` },
              ] : []),
            ]} />
            {hasFoilTiers ? (
              <p className="text-sm text-muted-foreground">
                按整个生产任务的件数分档，不按单次报工数量。1–1000 个的固定工资或 1001 个及以上的装版费只计一次。
              </p>
            ) : null}
          </>)}
        </section>
      )}
      <div className="flex flex-wrap items-center justify-between gap-4">
        <Link href="/account/password" className="inline-flex min-h-11 items-center underline">修改密码</Link>
        <LogoutButton />
      </div>
    </div>
  );
}

import Link from 'next/link';
import { notFound } from 'next/navigation';
import { randomUUID } from 'node:crypto';
import Decimal from 'decimal.js';
import { OutsourceStatus } from '@/generated/prisma/enums';
import { getOutsourceOrderDetail } from '@/lib/outsource';
import { isTerminalOutsourceStatus } from '@/lib/outsource/status-machine';
import {
  MetaList,
  PageHeader,
  StatusBadge as UiStatusBadge,
  TableEmptyState,
} from '@/components/ui-business';
import { BreadcrumbEntity } from '@/components/business/admin/breadcrumb-entity';
import { OutsourceActions } from '@/components/business/outsource/OutsourceActions';
import { OutsourceAmountForm } from '@/components/business/outsource/OutsourceAmountForm';
import { OutsourcePaymentForm } from '@/components/business/outsource/OutsourcePaymentForm';
import { formatDateShanghai, formatDateTimeShanghai } from '@/lib/format/dates';
import { requirePermission } from '@/lib/auth/permissions';
import { hasPermission } from '@/lib/auth/permissions-dict';
import { getSession } from '@/lib/auth/session';
import { getOutsourceTitleRef } from '@/lib/page-title/refs';
import { outsourceTitle } from '@/lib/page-title/titles';
import { OUTSOURCE_STATUS_REGISTRY } from '@/lib/ui/status-registry';

import { formatMoney } from '@/lib/dashboard/format';
type PageProps = { params: Promise<{ id: string }> };

export async function generateMetadata({ params }: PageProps) {
  const { id } = await params;
  const session = await getSession();
  if (!session || !hasPermission('outsource:manage', session.user.role)) {
    return { title: '外协单' };
  }
  const ref = await getOutsourceTitleRef(id);
  return {
    title: outsourceTitle(
      ref
        ? {
            supplierName: ref.supplierName,
            orderNo: ref.order?.orderNo ?? null,
          }
        : null,
    ),
  };
}

export default async function OutsourceDetailPage({ params }: PageProps) {
  // Page-level server-side authz (defense-in-depth: layout gate
  // doesn't re-run on soft navigation; lib read is unscoped global data).
  await requirePermission('outsource:manage');
  const { id } = await params;
  const row = await getOutsourceOrderDetail(id);
  if (!row) notFound();

  const canReceive = !isTerminalOutsourceStatus(row.status);
  // Don't offer cancel once the goods have landed — SPEC §4.3 makes
  // RECEIVED terminal. SENT / IN_PROGRESS only.
  const canCancel =
    row.status === OutsourceStatus.SENT ||
    row.status === OutsourceStatus.IN_PROGRESS;
  const payableAmount =
    row.amount === null ? null : new Decimal(row.amount.toString());
  const paidAmount = row.payments.reduce(
    (sum, payment) => sum.plus(payment.amount.toString()),
    new Decimal(0),
  );
  const remainingAmount = payableAmount?.minus(paidAmount) ?? null;
  const paymentLedgerInvalid = remainingAmount?.isNegative() ?? false;
  const statusDefinition = OUTSOURCE_STATUS_REGISTRY[row.status];

  return (
    <div className="space-y-6">
      {/* 顶栏面包屑显示业务编号。值来自上面已经查出来的数据，
          不产生额外请求；组件自身不渲染任何 DOM。 */}
      <BreadcrumbEntity label={row.supplierName} />
      <PageHeader
        title={`外协单：${row.supplierName}`}
        subtitle={
          <>
            工单号：
            {row.order ? (
              <Link
                href={`/orders/${row.order.id}`}
                className="font-sans tabular-nums underline hover:text-foreground"
              >
                {row.order.orderNo}
              </Link>
            ) : (
              '—'
            )}
          </>
        }
        status={
          <UiStatusBadge
            tone={statusDefinition.tone}
            dot={statusDefinition.dot}
          >
            {statusDefinition.label}
          </UiStatusBadge>
        }
      />

      <section className="rounded-xl border bg-card p-6 text-sm shadow-sm space-y-3">
        <h2 className="text-base font-semibold">基本信息</h2>
        <dl className="grid grid-cols-1 gap-x-6 gap-y-2 sm:grid-cols-2">
          {row.supplierContact ? <Row label="联系方式" value={row.supplierContact} full /> : null}
          {row.craftDescription ? <Row label="工艺" value={row.craftDescription} full /> : null}
          {row.specialRequirement ? <Row label="特殊要求" value={row.specialRequirement} full /> : null}
          <Row
            label="总数量"
            value={row.totalQty?.toLocaleString() ?? '—'}
            tabular
          />
          <Row
            label="关联款式"
            value={row.orderItemIds.length.toString()}
            tabular
          />
          {row.expectedDate ? <Row label="预计回货" value={formatDateShanghai(row.expectedDate)} /> : null}
          {row.actualDate ? <Row label="实际回货" value={formatDateShanghai(row.actualDate)} /> : null}
          {row.remark ? <Row label="备注" value={row.remark} full /> : null}
        </dl>
      </section>

      {row.status === OutsourceStatus.CANCELLED ? null : (
        <section className="rounded-xl border bg-card p-6 shadow-sm space-y-3">
          <h2 className="text-base font-semibold">外协金额确认</h2>
          <OutsourceAmountForm
            id={row.id}
            currentAmount={row.amount === null ? null : String(row.amount)}
            initialIdempotencyKey={randomUUID()}
          />
        </section>
      )}

      {row.amountChanges.length > 0 ? (
        <section className="rounded-xl border bg-card shadow-sm">
          <h2 className="border-b px-4 py-3 text-base font-semibold sm:px-6">
            金额变更记录（{row.amountChanges.length}）
          </h2>
          <ol className="divide-y text-sm">
            {row.amountChanges.map((change) => (
              <li
                key={change.id}
                className="grid min-w-0 gap-2 px-4 py-3 sm:grid-cols-[180px_180px_minmax(0,1fr)] sm:px-6"
              >
                <span className="font-sans tabular-nums">
                  {change.previousAmount === null
                    ? '未录入'
                    : formatMoney(change.previousAmount)}{' '}
                  → {formatMoney(change.newAmount)}
                </span>
                <MetaList className="text-xs text-muted-foreground">
                  {change.changedBy.displayName}
                  {formatDateTimeShanghai(change.createdAt)}
                </MetaList>
                <span className="admin-wrap-anywhere">{change.reason}</span>
              </li>
            ))}
          </ol>
        </section>
      ) : null}

      <section className="rounded-xl border bg-card shadow-sm">
        <h2 className="px-4 pt-4 text-base font-semibold sm:px-6">外协付款</h2>

        <dl className="grid grid-cols-3 gap-3 px-4 py-4 sm:px-6">
          <PaymentSummary
            label="外协加工应付"
            value={
              payableAmount === null ? '未确认' : formatMoney(payableAmount)
            }
          />
          <PaymentSummary label="已付" value={formatMoney(paidAmount)} />
          <PaymentSummary
            label="未付"
            value={
              remainingAmount === null
                ? '—'
                : paymentLedgerInvalid
                  ? '待对账'
                  : formatMoney(remainingAmount)
            }
          />
        </dl>

        <div className="border-t px-4 py-4 sm:px-6">
          {paymentLedgerInvalid ? (
            <p className="text-sm text-destructive" role="alert">
              累计已付超过确认应付金额，请先对账，暂不能继续记录付款。
            </p>
          ) : row.status !== OutsourceStatus.RECEIVED ? (
            <p className="text-sm text-muted-foreground">
              外协单回货后才能记录付款。
            </p>
          ) : payableAmount === null ? (
            <p className="text-sm text-muted-foreground">
              请先确认外协应付金额，再记录付款。
            </p>
          ) : remainingAmount?.isZero() ? (
            <p className="text-sm font-medium text-foreground">
              该外协单已结清。
            </p>
          ) : (
            <OutsourcePaymentForm
              id={row.id}
              supplierName={row.supplierName}
              orderNo={row.order?.orderNo ?? null}
              remainingAmount={remainingAmount?.toFixed(2) ?? '0.00'}
              initialIdempotencyKey={randomUUID()}
            />
          )}
        </div>

        <h3 className="border-t px-4 pt-4 text-sm font-semibold sm:px-6">
          付款明细（{row.payments.length}）
        </h3>
        {row.payments.length === 0 ? (
          <TableEmptyState
            variant="compact"
            title="暂无外协付款记录"
          />
        ) : (
          <ol className="divide-y text-sm">
            {row.payments.map((payment) => (
              <li
                key={payment.id}
                className="grid min-w-0 gap-2 px-4 py-3 sm:grid-cols-[140px_180px_minmax(0,1fr)] sm:px-6"
              >
                <span className="font-sans font-medium tabular-nums">
                  {formatMoney(payment.amount.toString())}
                </span>
                <MetaList className="text-xs text-muted-foreground">
                  {formatDateTimeShanghai(payment.paidAt)}
                  {payment.recordedBy.displayName}
                </MetaList>
                <MetaList className="admin-wrap-anywhere text-xs text-muted-foreground">
                  {payment.method}
                  {payment.reference}
                  {payment.remark}
                </MetaList>
              </li>
            ))}
          </ol>
        )}
      </section>

      {/* 终态没有可执行的操作，只收起卡片和标题；OutsourceActions 仍留在原位，
          否则刚提交的回货、取消回执会随它一起卸载。 */}
      <section
        className={
          canReceive || canCancel
            ? 'space-y-3 rounded-xl border bg-card p-6 shadow-sm'
            : undefined
        }
      >
        {canReceive || canCancel ? (
          <h2 className="text-base font-semibold">状态操作</h2>
        ) : null}
        <OutsourceActions
          id={row.id}
          canReceive={canReceive}
          canCancel={canCancel}
          supplierName={row.supplierName}
          orderNo={row.order?.orderNo ?? null}
          totalQty={row.totalQty}
          expectedDateLabel={formatDateShanghai(row.expectedDate)}
        />
      </section>
    </div>
  );
}

function PaymentSummary({ label, value }: { label: string; value: string }) {
  return (
    <div className="min-w-0">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="mt-1 font-sans text-lg font-semibold tabular-nums">
        {value}
      </dd>
    </div>
  );
}

function Row({
  label,
  value,
  tabular,
  full,
}: {
  label: string;
  value: string;
  tabular?: boolean;
  full?: boolean;
}) {
  return (
    <div className={full ? 'sm:col-span-2' : undefined}>
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd
        className={
          tabular ? 'font-sans tabular-nums' : 'admin-wrap-anywhere'
        }
      >
        {value}
      </dd>
    </div>
  );
}

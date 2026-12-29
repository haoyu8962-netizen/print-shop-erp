import { randomUUID } from 'node:crypto';
import { notFound } from 'next/navigation';
import Decimal from 'decimal.js';
import { requirePermission } from '@/lib/auth/permissions';
import { getAgentMonthlyBillDetail } from '@/lib/agent-monthly-billing/query';
import { findUnfinishedAdjustments } from '@/lib/agent-monthly-billing/unfinished-adjustments';
import { billAdjustmentKind, billScopedHref, remainingCreditAmount } from '@/lib/agent-monthly-billing/presentation';
import { createAgentMonthlyBillCreditAction, resumeAgentMonthlyBillCreditAction } from '@/actions/agent-monthly-bill';
import { CreateAgentMonthlyBillCreditForm } from '@/components/business/agent-monthly-billing/AgentMonthlyBillForms';
import { MetaList, PageHeader } from '@/components/ui-business';
import { BreadcrumbEntity, BreadcrumbParent } from '@/components/business/admin/breadcrumb-entity';
import { formatMoney } from '@/lib/dashboard/format';
import { formatDateTimeShanghai } from '@/lib/format/dates';

export const metadata = { title: '录入抵扣或补收' };

function adjustmentSummary(row: { requestedAmount: Decimal.Value; createdAt: Date }) {
  return `${billAdjustmentKind(row.requestedAmount)} ${formatMoney(new Decimal(row.requestedAmount).abs())}，${formatDateTimeShanghai(row.createdAt)}`;
}

export default async function CreditPage({ params, searchParams }: { params: Promise<{ id: string; itemId: string }>; searchParams?: Promise<{ returnTo?: string | string[] }> }) {
  await requirePermission('bill:manage');
  const { id, itemId } = await params;
  const { returnTo } = await searchParams ?? {};
  const bill = await getAgentMonthlyBillDetail(id, { kind: 'item', itemId });
  const item = bill?.items.find((row) => row.id === itemId);
  if (!bill || !item) notFound();
  const remaining = remainingCreditAmount(item.settledFeeSnapshot, item.credits);
  const unfinished = item.credits.length > 0
    ? await findUnfinishedAdjustments({ itemId: item.id, agentUserId: bill.agentUserId, period: bill.period })
    : [];
  const recorded = item.credits.filter((credit) => !unfinished.some((row) => row.creditId === credit.id));
  const canCredit = new Decimal(remaining).gt(0);
  return <div className="mx-auto w-full max-w-3xl space-y-6">
    {/* 返回月账单由面包屑父级承担，带上原列表的筛选（returnTo）；父级显示账单标题。 */}
    <BreadcrumbEntity label={`${bill.period} · ${bill.agentDisplayNameSnapshot}`} />
    <BreadcrumbParent href={billScopedHref(`/owner/agent-bills/${id}`, returnTo)} />
    <PageHeader title="录入抵扣或补收" subtitle={<MetaList>{bill.period}{item.orderNoSnapshot}</MetaList>} />
    <MetaList className="break-words">{bill.agentDisplayNameSnapshot}<span className="break-all">{bill.agentUsernameSnapshot}</span></MetaList>
    <dl className="grid gap-4 sm:grid-cols-2">
      <div><dt className="text-sm text-muted-foreground">原结算金额</dt><dd>{formatMoney(item.settledFeeSnapshot)}</dd></div>
      <div><dt className="text-sm text-muted-foreground">本工单可新增的抵扣金额</dt><dd>{formatMoney(remaining)}</dd></div>
    </dl>
    {bill.status === 'DRAFT' ? <p>账单尚未确认，请返回账单核对金额。</p> : <>
      {canCredit || unfinished.length > 0 ? null : <p>该工单已无可抵扣金额，只能录补收。</p>}
      <CreateAgentMonthlyBillCreditForm
        submitAction={createAgentMonthlyBillCreditAction.bind(null, id)}
        resumeAction={resumeAgentMonthlyBillCreditAction.bind(null, id)}
        unfinishedCredits={unfinished.map((row) => ({ creditId: row.creditId, summary: adjustmentSummary(row), reason: row.reason }))}
        sourceItemId={item.id} sourceAmount={remaining} initialIdempotencyKey={randomUUID()}
        canCredit={canCredit}
      />
    </>}
    {recorded.length > 0 ? <section className="space-y-3">
      <h2 className="font-semibold">该工单已录入</h2>
      <ul className="divide-y text-sm">
        {recorded.map((credit) => <li key={credit.id} className="py-3">
          <p className="tabular-nums">{adjustmentSummary(credit)}</p>
          <p className="break-words text-muted-foreground">{credit.reason}</p>
        </li>)}
      </ul>
    </section> : null}
  </div>;
}

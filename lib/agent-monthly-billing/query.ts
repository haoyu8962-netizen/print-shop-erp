import type { Prisma } from '@/generated/prisma/client';
import { agentBillPeriodRange } from './period';
import { paginationWindow, paginatedResult } from '@/lib/admin/table';
import { agentBillWhere } from './list-filter';
import { summarizeAgentBills } from './list-summary';
import {
  AgentMonthlyBillStatus,
  OrderSettlementType,
} from '../../generated/prisma/enums';
import { db } from '../db';
import { UNBILLED_ORDER_WHERE } from './eligibility';
import { AgentMonthlyBillingError } from './errors';
import { assertAgentBillPeriod } from './period';
import { readAgentBillReviewToken } from './review-token';
import { completeBillMembers, firstMembers, type MemberRequest } from './member-query';

export type AgentMonthlyBillListFilter = {
  period?: string;
  status?: AgentMonthlyBillStatus;
  agentUserId?: string;
  page?: number;
  pageSize?: number;
};

function pageNumber(value: number | undefined): number {
  return Number.isInteger(value) && (value ?? 0) > 0 ? value! : 1;
}

function pageSize(value: number | undefined): number {
  if (!Number.isInteger(value) || (value ?? 0) < 1) return 30;
  return Math.min(value!, 100);
}

export async function listAgentMonthlyBills(
  filter: AgentMonthlyBillListFilter = {},
) {
  if (filter.period) assertAgentBillPeriod(filter.period);
  const page = pageNumber(filter.page);
  const take = pageSize(filter.pageSize);
  const where = agentBillWhere(filter);
  return db.$transaction(async (tx) => {
    const total = await tx.agentMonthlyBill.count({ where });
    const window = paginationWindow(total, page, take);
    const rows = await tx.agentMonthlyBill.findMany({
      where,
      select: {
        id: true,
        period: true,
        agentUserId: true,
        agentUsernameSnapshot: true,
        agentDisplayNameSnapshot: true,
        memberSubtotal: true,
        adjustmentAmount: true,
        totalAmount: true,
        status: true,
        confirmedAt: true,
        paidAt: true,
        _count: { select: { items: true } },
      },
      orderBy: [{ period: 'desc' }, { createdAt: 'desc' }, { id: 'desc' }],
      skip: window.skip,
      take: window.take,
    });
    const summary = await summarizeAgentBills(tx, where);
    return { ...paginatedResult(rows, total, window), summary };
  }, { isolationLevel: 'RepeatableRead' });
}

const ownerItemInclude = {
  order: { select: { customName: true } },
  credits: {
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    include: {
      createdBy: { select: { id: true, displayName: true } },
      allocations: {
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        include: { bill: { select: { id: true, period: true, status: true } } },
      },
    },
  },
} satisfies Prisma.AgentMonthlyBillItemInclude;

export async function getAgentMonthlyBillDetail(id: string, request?: MemberRequest) {
  if (!id.trim()) throw new AgentMonthlyBillingError('账单标识不合法');
  return db.$transaction(async tx => {
    const source = await tx.agentMonthlyBill.findUnique({
      where: { id },
      include: {
        agentUser: { select: { id: true, username: true, displayName: true, role: true } },
        confirmedBy: { select: { id: true, displayName: true } },
        paidBy: { select: { id: true, displayName: true } },
        receipt: { include: { recordedBy: { select: { id: true, displayName: true } } } },
        _count: { select: { items: true } },
        items: { ...firstMembers(request), include: ownerItemInclude },
        adjustments: {
          orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
          include: {
            credit: {
              include: {
                sourceItem: {
                  select: { id: true, orderId: true, orderNoSnapshot: true, bill: { select: { id: true, period: true } } },
                },
              },
            },
          },
        },
      },
    });
    if (!source) return null;
    const { _count, items, ...bill } = source;
    const result = await completeBillMembers(tx, { billId: id }, items, _count.items, request,
      batch => tx.agentMonthlyBillItem.findMany({ ...batch, include: ownerItemInclude }));
    // 翻页或筛选时，确认依据仍覆盖同一快照内的整张草稿。
    const reviewToken = result.memberPage && bill.status === AgentMonthlyBillStatus.DRAFT
      ? await readAgentBillReviewToken(tx, id) : undefined;
    return { ...bill, ...result, ...(reviewToken ? { reviewToken } : {}) };
  }, { isolationLevel: 'RepeatableRead' });
}

export async function getAgentMonthlyBillingStats() {
  const [receivable, unbilledCount, draftCount] = await Promise.all([
    db.agentMonthlyBill.aggregate({
      where: { status: AgentMonthlyBillStatus.CONFIRMED },
      _sum: { totalAmount: true },
      _count: { _all: true },
    }),
    db.order.count({
      where: UNBILLED_ORDER_WHERE,
    }),
    db.agentMonthlyBill.count({
      where: { status: AgentMonthlyBillStatus.DRAFT },
    }),
  ]);
  return {
    receivableAmount: String(receivable._sum.totalAmount ?? '0.00'),
    receivableBillCount: receivable._count._all,
    unbilledOrderCount: unbilledCount,
    draftBillCount: draftCount,
  };
}

export async function listAgentBillAccounts() {
  return db.user.findMany({
    where: {
      OR: [
        { agentMonthlyBills: { some: {} } },
        {
          submittedOrders: {
            some: { settlementType: OrderSettlementType.EXTERNAL_SALES },
          },
        },
      ],
    },
    select: { id: true, username: true, displayName: true, isActive: true },
    orderBy: [{ displayName: 'asc' }, { id: 'asc' }],
  });
}

export async function listUnbilledAgentOrders(filter: { page: number; period?: string }) {
  const range = filter.period ? agentBillPeriodRange(filter.period) : undefined;
  const where: Prisma.OrderWhereInput = {
    ...UNBILLED_ORDER_WHERE,
    ...(range ? { settledAt: { gte: range.start, lt: range.end } } : {}),
  };
  return db.$transaction(async (tx) => {
    const total = await tx.order.count({ where });
    const window = paginationWindow(total, pageNumber(filter.page), 30);
    const rows = await tx.order.findMany({
      where, select: { id: true, orderNo: true, customName: true, settledAt: true, settledFee: true, submitter: { select: { id: true, username: true, displayName: true } } },
      orderBy: [{ settledAt: 'asc' }, { id: 'asc' }], skip: window.skip, take: window.take,
    });
    return paginatedResult(rows, total, window);
  }, { isolationLevel: 'RepeatableRead' });
}

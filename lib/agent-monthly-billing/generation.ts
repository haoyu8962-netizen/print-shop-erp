import Decimal from 'decimal.js';
import { createBillSettlementDetail } from './settlement-detail';
import {
  MEMBER_BATCH_SIZE, prepareDraftBatch, readBillOrderIds, replaceDraftMembers, type DraftBatch, type DraftMember,
} from './draft-members';
import { Prisma } from '../../generated/prisma/client';
import {
  AgentMonthlyBillStatus,
  OrderStatus,
  Role,
} from '../../generated/prisma/enums';
import { formatMoney } from '../dashboard/format';
import { db } from '../db';
import {
  assertExecutionFence,
  type ExecutionFence,
} from '../execution-fence';
import { lockSettlementCutoffExclusive } from '../finance/settlement-cutoff-lock';
import { MONTHLY_BILLABLE_ORDER_WHERE, UNBILLED_ORDER_WHERE } from './eligibility';
import { AgentMonthlyBillingError, AgentMonthlyBillFrozenError } from './errors';
import {
  lockAgentBill,
  lockAgentBillCredit,
  lockAgentPeriod,
} from './locks';
import { BILL_AMOUNT_MAX } from './limits';
import {
  agentBillPeriodOf,
  agentBillPeriodRange,
  assertClosedAgentBillPeriod,
} from './period';
import type {
  AgentMonthlyBillActor,
  AgentMonthlyBillGenerationResult,
  AgentMonthlyBillGenerationRow,
} from './types';

type Tx = Prisma.TransactionClient;

const ELIGIBLE_ORDER_SELECT = {
  id: true,
  orderNo: true,
  customName: true,
  submitterId: true,
  status: true,
  // 客户名称/简称已停用、不再展示（业主 2026-09-27），但确认触发器要求成员
  // customerRefSnapshot 与 Order.customerRef 一致，这里必须照旧读取并写入快照。
  customerRef: true,
  workOrderVersion: true,
  settledFee: true,
  processingAmount: true,
  totalAmount: true,
  customerCharges: { orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], select: { amount: true, description: true, status: true } },
  settledAt: true,
} satisfies Prisma.OrderSelect;

type EligibleOrder = Prisma.OrderGetPayload<{
  select: typeof ELIGIBLE_ORDER_SELECT;
}>;

function decimal(value: unknown): Decimal {
  if (
    value === null ||
    value === undefined ||
    (typeof value !== 'string' &&
      typeof value !== 'number' &&
      typeof value !== 'object')
  ) {
    throw new AgentMonthlyBillingError('账单金额缺失或异常，请联系管理员核对结算金额');
  }
  try {
    const parsed = new Decimal(String(value));
    if (!parsed.isFinite()) throw new Error('non-finite');
    return parsed;
  } catch {
    throw new AgentMonthlyBillingError('账单金额缺失或异常，请联系管理员核对结算金额');
  }
}

function money(value: unknown): string {
  return decimal(value).toFixed(2);
}

function assertAdmin(actor: AgentMonthlyBillActor): void {
  if (actor.role !== Role.ADMIN) {
    throw new AgentMonthlyBillingError('只有管理员可以操作代理商月度账单');
  }
}

export function monthlyBillCandidateWhere(
  agentUserId: string | undefined,
  period: string,
): Prisma.OrderWhereInput {
  const { start, end } = agentBillPeriodRange(period);
  return {
    ...(agentUserId ? { submitterId: agentUserId } : {}),
    ...MONTHLY_BILLABLE_ORDER_WHERE,
    settledAt: { gte: start, lt: end },
  };
}

function memberSnapshot(order: EligibleOrder): DraftMember {
  if (order.settledFee === null || order.settledAt === null) {
    throw new AgentMonthlyBillingError('待入账工单缺少结算金额或时间，请在未出账工单中核对');
  }
  // 取消单按最终议定金额入账，原报价中尚未确定的费用不参与合计。
  const fee = decimal(order.settledFee);
  if (order.status !== OrderStatus.CANCELLED) {
    const total = decimal(order.totalAmount);
    const charges = order.customerCharges.filter(charge => charge.status !== 'WAIVED')
      .reduce((sum, charge) => sum.plus(decimal(charge.amount)), new Decimal(0));
    if (!decimal(order.processingAmount).plus(charges).eq(total)) {
      throw new AgentMonthlyBillingError('工单总额与加工费及对客收费明细不一致');
    }
    if (!fee.eq(total)) throw new AgentMonthlyBillingError('结算金额与工单总额不一致');
  }
  const detail = createBillSettlementDetail(order);
  if (!detail) throw new AgentMonthlyBillingError('请核对结算明细后重新生成');
  return {
    orderId: order.id,
    orderNoSnapshot: order.orderNo,
    workOrderVersionSnapshot: order.workOrderVersion,
    orderStatusSnapshot: order.status,
    customerRefSnapshot: order.customerRef,
    settledFeeSnapshot: fee.toFixed(2),
    settlementDetailSnapshot: detail,
    settledAtSnapshot: order.settledAt,
  };
}

async function readEligibleOrders(
  tx: Tx,
  agentUserId: string,
  period: string,
  onInvalid?: (error: AgentMonthlyBillGenerationResult['errors'][number]) => void,
  displayName = agentUserId,
): Promise<DraftBatch[]> {
  const batches: DraftBatch[] = [];
  const where = monthlyBillCandidateWhere(agentUserId, period);
  let subtotal = new Decimal(0);
  let after: string | undefined;
  // 持有结算截止锁期间按工单主键前进。每批收费查询只使用本批的工单 ID。
  for (;;) {
    const orders: EligibleOrder[] = await tx.order.findMany({
      where: after ? { ...where, id: { gt: after } } : where,
      select: ELIGIBLE_ORDER_SELECT,
      orderBy: { id: 'asc' },
      take: MEMBER_BATCH_SIZE,
    });
    const members: DraftMember[] = [];
    for (const order of orders) {
      try {
        const member = memberSnapshot(order);
        subtotal = subtotal.plus(member.settledFeeSnapshot);
        members.push(member);
      } catch (error) {
        if (!(error instanceof AgentMonthlyBillingError)) throw error;
        const message = `工单 ${order.orderNo}：${error.message}`;
        if (!onInvalid) throw new AgentMonthlyBillingError(message);
        onInvalid({ agentUserId, message });
      }
    }
    if (members.length) batches.push(await prepareDraftBatch(members));
    if (orders.length < MEMBER_BATCH_SIZE) break;
    after = orders[orders.length - 1]!.id;
  }
  const limitReason = subtotalLimitReason(subtotal);
  if (limitReason) {
    const message = `销售 ${displayName}：${limitReason}`;
    if (!onInvalid) throw new AgentMonthlyBillingError(message);
    onInvalid({ agentUserId, message });
  }
  return batches;
}

/** 跨月调整分摊时已按上限控制，超限只可能来自工单合计。返回原因，未超限返回 null。 */
function subtotalLimitReason(memberSubtotal: Decimal): string | null {
  if (memberSubtotal.abs().lte(BILL_AMOUNT_MAX)) return null;
  return `工单合计 ${formatMoney(memberSubtotal)} 超出账单金额上限 ${formatMoney(BILL_AMOUNT_MAX)}，请核对工单结算金额`;
}

async function recalculateDraftTotals(
  tx: Tx,
  billId: string,
): Promise<{
  memberSubtotal: string;
  adjustmentAmount: string;
  totalAmount: string;
}> {
  const [members, adjustments] = await Promise.all([
    tx.agentMonthlyBillItem.aggregate({
      where: { billId },
      _sum: { settledFeeSnapshot: true },
    }),
    tx.agentMonthlyBillAdjustment.aggregate({
      where: { billId },
      _sum: { amount: true },
    }),
  ]);
  const memberSubtotal = decimal(
    members._sum.settledFeeSnapshot ?? '0',
  );
  const limitReason = subtotalLimitReason(memberSubtotal);
  if (limitReason) throw new AgentMonthlyBillingError(limitReason);
  const adjustmentAmount = decimal(adjustments._sum.amount ?? '0');
  const totalAmount = memberSubtotal.plus(adjustmentAmount);
  if ([memberSubtotal, adjustmentAmount, totalAmount].some(value => value.abs().gt(BILL_AMOUNT_MAX))) {
    throw new AgentMonthlyBillingError('账单金额超出上限，请核对当月工单与跨月调整。');
  }
  await tx.agentMonthlyBill.update({
    where: { id: billId },
    data: {
      memberSubtotal: memberSubtotal.toFixed(2),
      adjustmentAmount: adjustmentAmount.toFixed(2),
      totalAmount: totalAmount.toFixed(2),
    },
    select: { id: true },
  });
  return {
    memberSubtotal: memberSubtotal.toFixed(2),
    adjustmentAmount: adjustmentAmount.toFixed(2),
    totalAmount: totalAmount.toFixed(2),
  };
}

/** 账期之前有工单结算、但还没有生成账单的月份。 */
async function readUngeneratedPeriods(tx: Tx, agentIds: string[], period: string) {
  const [orders, bills] = await Promise.all([
    tx.order.findMany({
      where: { ...UNBILLED_ORDER_WHERE, submitterId: { in: agentIds }, settledAt: { lt: agentBillPeriodRange(period).start } },
      select: { submitterId: true, settledAt: true },
    }),
    tx.agentMonthlyBill.findMany({
      where: { agentUserId: { in: agentIds }, period: { lt: period } },
      select: { agentUserId: true, period: true },
    }),
  ]);
  const generated = new Set(bills.map((bill) => `${bill.agentUserId}:${bill.period}`));
  return orders
    .map((order) => ({ agentUserId: order.submitterId, period: agentBillPeriodOf(order.settledAt!) }))
    .filter((order) => !generated.has(`${order.agentUserId}:${order.period}`));
}

/**
 * Rebuild the target DRAFT bill's allocations from immutable credit facts.
 * Credits are consumed oldest-first, never below a zero bill total. Any
 * residual stays derived/unallocated and is available to a later open month.
 */
export async function allocateOutstandingCreditsInTx(
  tx: Tx,
  input: {
    billId: string;
    agentUserId: string;
    period: string;
  },
): Promise<{
  memberSubtotal: string;
  adjustmentAmount: string;
  totalAmount: string;
}> {
  const bill = await tx.agentMonthlyBill.findUnique({
    where: { id: input.billId },
    select: { status: true },
  });
  if (!bill) throw new AgentMonthlyBillingError('月度账单不存在');
  if (bill.status !== AgentMonthlyBillStatus.DRAFT) {
    throw new AgentMonthlyBillFrozenError();
  }

  // 先锁后读：已分摊额度必须在持有每条来源锁之后读取。同一销售不同月份的草稿可以
  // 并发重排（如工单结算更正只锁本月），锁前读到的分摊会过期，导致多分并被触发器拒绝。
  const creditIds = (
    await tx.agentMonthlyBillCredit.findMany({
      where: {
        sourceItem: {
          bill: {
            agentUserId: input.agentUserId,
            period: { lt: input.period },
          },
        },
      },
      select: { id: true },
    })
  ).map((credit) => credit.id).sort((a, b) => a.localeCompare(b));
  for (const creditId of creditIds) {
    await lockAgentBillCredit(tx, creditId);
  }
  const credits = await tx.agentMonthlyBillCredit.findMany({
    where: { id: { in: creditIds } },
    select: {
      id: true,
      requestedAmount: true,
      createdAt: true,
      allocations: {
        select: { billId: true, amount: true },
      },
      sourceItem: { select: { bill: { select: { period: true } } } },
    },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
  });
  // 补收只计入来源之后最早的草稿账单：更早的草稿还在时留给它，避免较晚月份先确认
  // 把补收冻结在错误的月份。
  const earlierDraftPeriods = (
    await tx.agentMonthlyBill.findMany({
      where: {
        agentUserId: input.agentUserId,
        status: AgentMonthlyBillStatus.DRAFT,
        period: { lt: input.period },
      },
      select: { period: true },
    })
  ).map((draft) => draft.period);
  // 没有工单的账单只为补收建立：较早月份还有工单没有生成账单时，补收同样留给那个月。
  const hasMembers = await tx.agentMonthlyBillItem.findFirst({ where: { billId: input.billId }, select: { id: true } });
  const hasSurcharges = credits.some((credit) => decimal(credit.requestedAmount).isPositive());
  const earlierPeriods = hasMembers || !hasSurcharges ? earlierDraftPeriods
    : [...earlierDraftPeriods, ...(await readUngeneratedPeriods(tx, [input.agentUserId], input.period)).map((row) => row.period)];
  const reservedForEarlier = (sourcePeriod: string) =>
    earlierPeriods.some((period) => period > sourcePeriod);

  // DRAFT allocations are projections of immutable credits, so rebuilding is
  // safe and prevents repeated generation from double-consuming a credit.
  await tx.agentMonthlyBillAdjustment.deleteMany({
    where: { billId: input.billId },
  });

  const memberAggregate = await tx.agentMonthlyBillItem.aggregate({
    where: { billId: input.billId },
    _sum: { settledFeeSnapshot: true },
  });
  let remainingCapacity = decimal(
    memberAggregate._sum.settledFeeSnapshot ?? '0',
  );

  const unallocatedOf = (credit: (typeof credits)[number]) =>
    decimal(credit.requestedAmount)
      .abs()
      .minus(
        credit.allocations
          .filter((allocation) => allocation.billId !== input.billId)
          .reduce(
            (sum, allocation) => sum.plus(decimal(allocation.amount).abs()),
            new Decimal(0),
          ),
      );

  // 补收（正数，业主 2026-10-01）全额计入最早的草稿账单，同时提高本月可抵扣的额度。
  for (const credit of credits) {
    if (!decimal(credit.requestedAmount).isPositive()) continue;
    if (reservedForEarlier(credit.sourceItem.bill.period)) continue;
    const unallocated = unallocatedOf(credit);
    if (unallocated.lte(0)) continue;
    // 补收根记录不可改：放不进本账单的存储上限时整笔留待之后的账单，绝不让账单生成 /
    // 确认因溢出失败（录入时已按最坏情况校验，这里兜住之后工单合计又增长的情况）。
    if (remainingCapacity.plus(unallocated).gt(BILL_AMOUNT_MAX)) continue;
    await tx.agentMonthlyBillAdjustment.create({
      data: {
        billId: input.billId,
        creditId: credit.id,
        amount: unallocated.toFixed(2),
      },
      select: { id: true },
    });
    remainingCapacity = remainingCapacity.plus(unallocated);
  }

  // 抵扣（负数）按录入先后在剩余额度内分摊，账单合计不会被抵成负数。
  for (const credit of credits) {
    if (!decimal(credit.requestedAmount).isNegative()) continue;
    if (remainingCapacity.lte(0)) break;
    const unallocated = unallocatedOf(credit);
    if (unallocated.lte(0)) continue;

    const allocated = Decimal.min(unallocated, remainingCapacity);
    await tx.agentMonthlyBillAdjustment.create({
      data: {
        billId: input.billId,
        creditId: credit.id,
        amount: allocated.negated().toFixed(2),
      },
      select: { id: true },
    });
    remainingCapacity = remainingCapacity.minus(allocated);
  }

  return recalculateDraftTotals(tx, input.billId);
}

type DraftPeriod = { id: string; period: string };

/** 调用方已持有结算截止锁，释放暂分金额前先按月份锁定全部相关草稿。 */
export async function reflowDraftCreditsInTx(tx: Tx, agentUserId: string, drafts: DraftPeriod[]) {
  const ordered = [...drafts].sort((a, b) => a.period.localeCompare(b.period));
  for (const { period } of ordered) await lockAgentPeriod(tx, agentUserId, period);
  for (const { id } of ordered) await lockAgentBill(tx, id);
  if (ordered.length > 1) {
    await tx.agentMonthlyBillAdjustment.deleteMany({
      where: { billId: { in: ordered.map(({ id }) => id) } },
    });
  }
  const totals = new Map<string, Awaited<ReturnType<typeof recalculateDraftTotals>>>();
  for (const { id, period } of ordered) {
    totals.set(id, await allocateOutstandingCreditsInTx(tx, { billId: id, agentUserId, period }));
  }
  return totals;
}

/** 工单更正持有共享截止锁，已经锁定当前月份，继续按月份升序取得后续草稿锁。 */
export async function reflowAfterMemberChangeInTx(
  tx: Tx,
  input: { billId: string; agentUserId: string; period: string },
  scope: 'all' | 'this-and-later',
) {
  const hasAdjustments = await tx.agentMonthlyBillCredit.findFirst({
    where: { sourceItem: { bill: { agentUserId: input.agentUserId } } },
    select: { id: true },
  });
  if (!hasAdjustments) return recalculateDraftTotals(tx, input.billId);
  const otherDrafts = await tx.agentMonthlyBill.findMany({
    where: {
      agentUserId: input.agentUserId,
      status: AgentMonthlyBillStatus.DRAFT,
      period: scope === 'all' ? { not: input.period } : { gt: input.period },
    },
    select: { id: true, period: true },
  });
  const totals = await reflowDraftCreditsInTx(tx, input.agentUserId, [
    { id: input.billId, period: input.period }, ...otherDrafts,
  ]);
  return totals.get(input.billId)!;
}

/** Refreshes a mutable bill from current authoritative settlement facts. */
export async function synchronizeDraftBillInTx(
  tx: Tx,
  input: {
    billId: string;
    agentUserId: string;
    period: string;
  },
): Promise<{
  orderCount: number;
  memberSubtotal: string;
  adjustmentAmount: string;
  totalAmount: string;
}> {
  const bill = await tx.agentMonthlyBill.findUnique({
    where: { id: input.billId },
    select: { status: true },
  });
  if (!bill) throw new AgentMonthlyBillingError('月度账单不存在');
  if (bill.status !== AgentMonthlyBillStatus.DRAFT) {
    throw new AgentMonthlyBillFrozenError();
  }

  const candidates = await readEligibleOrders(tx, input.agentUserId, input.period);
  return writeDraft(tx, input, candidates);
}

async function writeDraft(
  tx: Tx,
  input: { billId: string; agentUserId: string; period: string },
  candidates: DraftBatch[],
) {
  await replaceDraftMembers(tx, input.billId, candidates);

  // 生成与确认均持有独占截止锁，按账期重新分配后再冻结本月金额。
  const totals = await reflowAfterMemberChangeInTx(tx, input, 'all');
  return { orderCount: candidates.reduce((count, batch) => count + batch.orders.length, 0), ...totals };
}

async function frozenBillResult(
  tx: Tx,
  candidates: DraftBatch[],
  bill: {
    id: string;
    agentUserId: string;
    period: string;
    status: AgentMonthlyBillStatus;
    memberSubtotal: unknown;
    adjustmentAmount: unknown;
    totalAmount: unknown;
  },
): Promise<AgentMonthlyBillGenerationRow> {
  const attachedIds = new Set(await readBillOrderIds(tx, bill.id));
  for (const { orders } of candidates) {
    const unbilled = orders.find(order => !attachedIds.has(order.orderId));
    if (unbilled) {
      throw new AgentMonthlyBillFrozenError(
        `本月账单已确认，工单 ${unbilled.orderNoSnapshot} 尚未入账，请联系管理员核对该工单`,
      );
    }
  }
  return {
    billId: bill.id,
    agentUserId: bill.agentUserId,
    period: bill.period,
    status: bill.status,
    orderCount: attachedIds.size,
    memberSubtotal: money(bill.memberSubtotal),
    adjustmentAmount: money(bill.adjustmentAmount),
    totalAmount: money(bill.totalAmount),
    created: false,
  };
}

/**
 * 有补收尚未计入任何账单的销售，当月没有工单也要出账，否则这笔补收一直收不到。
 * 来源月份与本月之间还有草稿，或还有工单没有生成账单时，补收归那个月，不为本月新建账单。
 * 只有抵扣时没有应收，不出账。
 */
async function agentsAwaitingSurcharge(tx: Tx, period: string): Promise<string[]> {
  const waiting = await tx.$queryRaw<{ agentUserId: string; period: string }[]>`
    SELECT DISTINCT source."agentUserId", source."period"
    FROM "AgentMonthlyBillCredit" credit
    JOIN "AgentMonthlyBillItem" item ON item."id" = credit."sourceItemId"
    JOIN "AgentMonthlyBill" source ON source."id" = item."billId"
    WHERE credit."requestedAmount" > 0
      AND source."period" < ${period}
      AND credit."requestedAmount" > COALESCE((
        SELECT SUM(used."amount") FROM "AgentMonthlyBillAdjustment" used WHERE used."creditId" = credit."id"
      ), 0)
      AND NOT EXISTS (
        SELECT 1 FROM "AgentMonthlyBill" draft
        WHERE draft."agentUserId" = source."agentUserId" AND draft."status" = 'DRAFT'
          AND draft."period" > source."period" AND draft."period" < ${period}
      )
  `;
  if (waiting.length === 0) return [];
  const agentIds = [...new Set(waiting.map((row) => row.agentUserId))];
  const ungenerated = await readUngeneratedPeriods(tx, agentIds, period);
  return agentIds.filter((agentUserId) => waiting.some((row) => row.agentUserId === agentUserId &&
    !ungenerated.some((order) => order.agentUserId === agentUserId && order.period > row.period)));
}

/**
 * Creates or refreshes one unique DRAFT per agent and Shanghai settlement
 * month. The exclusive cut-off is the transaction's first database operation.
 */
export async function generateAgentMonthlyBillsForPeriod(
  period: string,
  actor: AgentMonthlyBillActor,
  options: { now?: Date; fence?: ExecutionFence } = {},
): Promise<AgentMonthlyBillGenerationResult> {
  assertAdmin(actor);
  assertClosedAgentBillPeriod(period, options.now);
  await assertExecutionFence(options.fence);

  return db.$transaction(async (tx) => {
    await lockSettlementCutoffExclusive(tx);
    const errors: AgentMonthlyBillGenerationResult['errors'] = [];
    const [sales, existingBills, surcharged] = await Promise.all([
      tx.order.groupBy({ by: ['submitterId'], where: monthlyBillCandidateWhere(undefined, period) }),
      tx.agentMonthlyBill.findMany({
        where: { period },
        select: { id: true, agentUserId: true },
      }),
      agentsAwaitingSurcharge(tx, period),
    ]);
    const agentIds = Array.from(
      new Set([
        ...sales.map((order) => order.submitterId),
        ...existingBills.map((bill) => bill.agentUserId),
        ...surcharged,
      ]),
    ).sort();

    for (const agentUserId of agentIds) {
      await lockAgentPeriod(tx, agentUserId, period);
    }
    const users = await tx.user.findMany({
      where: { id: { in: agentIds } },
      select: { id: true, username: true, displayName: true },
    });
    const userById = new Map(users.map((user) => [user.id, user] as const));
    const generated: AgentMonthlyBillGenerationRow[] = [];
    const unchanged: AgentMonthlyBillGenerationRow[] = [];

    for (const agentUserId of agentIds) {
      await assertExecutionFence(options.fence);
      // 每位销售只读一次明细。核对所有批次后再写账，异常时完整保留该销售的原草稿。
      const priorErrors = errors.length;
      const user = userById.get(agentUserId);
      const candidates = await readEligibleOrders(tx, agentUserId, period, error => errors.push(error), user?.displayName ?? agentUserId);
      if (errors.length !== priorErrors) continue;
      let bill = await tx.agentMonthlyBill.findUnique({
        where: { agentUserId_period: { agentUserId, period } },
        select: {
          id: true,
          agentUserId: true,
          period: true,
          status: true,
          memberSubtotal: true,
          adjustmentAmount: true,
          totalAmount: true,
        },
      });
      let created = false;
      if (!bill) {
        if (!user) {
          throw new AgentMonthlyBillingError(`代理商账号 ${agentUserId} 不存在`);
        }
        bill = await tx.agentMonthlyBill.create({
          data: {
            agentUserId,
            period,
            agentUsernameSnapshot: user.username,
            agentDisplayNameSnapshot: user.displayName,
            memberSubtotal: '0.00',
            adjustmentAmount: '0.00',
            totalAmount: '0.00',
          },
          select: {
            id: true,
            agentUserId: true,
            period: true,
            status: true,
            memberSubtotal: true,
            adjustmentAmount: true,
            totalAmount: true,
          },
        });
        created = true;
      }
      await lockAgentBill(tx, bill.id);

      if (bill.status !== AgentMonthlyBillStatus.DRAFT) {
        unchanged.push(await frozenBillResult(tx, candidates, bill));
        continue;
      }
      const synchronized = await writeDraft(tx, {
        billId: bill.id,
        agentUserId,
        period,
      }, candidates);
      generated.push({
        billId: bill.id,
        agentUserId,
        period,
        status: AgentMonthlyBillStatus.DRAFT,
        orderCount: synchronized.orderCount,
        memberSubtotal: synchronized.memberSubtotal,
        adjustmentAmount: synchronized.adjustmentAmount,
        totalAmount: synchronized.totalAmount,
        created,
      });
    }

    return { period, generated, unchanged, errors };
  });
}

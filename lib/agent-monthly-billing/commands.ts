import Decimal from 'decimal.js';
import type { Prisma } from '../../generated/prisma/client';
import { AgentMonthlyBillStatus, Role } from '../../generated/prisma/enums';
import { databaseClockNow } from '../background-jobs/clock';
import { db } from '../db';
import {
  lockSettlementCutoffExclusive,
  lockSettlementCutoffShared,
} from '../finance/settlement-cutoff-lock';
import {
  AgentMonthlyBillAllocationUnfinishedError,
  AgentMonthlyBillingError,
  AgentMonthlyBillNotFoundError,
  AgentMonthlyBillReceiptConflictError,
  AgentMonthlyBillReviewRequiredError,
  InvalidAgentMonthlyBillTransitionError,
} from './errors';
import {
  reflowDraftCreditsInTx,
  synchronizeDraftBillInTx,
} from './generation';
import { BILL_AMOUNT_MAX } from './limits';
import {
  lockAgentBill,
  lockAgentBillRequest,
  lockAgentPeriod,
  lockAgentSurcharges,
} from './locks';
import { billAdjustmentKind, creditAllocationSummary, type CreditAllocationSummary } from './presentation';
import { readAgentBillReviewToken } from './review-token';
import type { AgentMonthlyBillActor } from './types';
import { findUnfinishedAdjustments } from './unfinished-adjustments';

type Tx = Prisma.TransactionClient;

function assertAdmin(actor: AgentMonthlyBillActor): void {
  if (actor.role !== Role.ADMIN) {
    throw new AgentMonthlyBillingError('只有管理员可以操作代理商月度账单');
  }
}

function normalizeIdempotencyKey(value: string): string {
  const key = value.trim();
  if (key.length < 1 || key.length > 128) {
    throw new AgentMonthlyBillingError('请求标识不合法');
  }
  return key;
}

function normalizeOptionalText(
  value: string | null | undefined,
  maxLength: number,
  label: string,
): string | null {
  const normalized = value?.trim() || null;
  if (normalized && normalized.length > maxLength) {
    throw new AgentMonthlyBillingError(`${label}过长`);
  }
  return normalized;
}

function positiveMoney(value: string): Decimal {
  let parsed: Decimal;
  try {
    parsed = new Decimal(value);
  } catch {
    throw new AgentMonthlyBillingError('调整金额不合法');
  }
  if (
    !parsed.isFinite() ||
    parsed.lte(0) ||
    parsed.decimalPlaces() > 2 ||
    parsed.gt(BILL_AMOUNT_MAX)
  ) {
    throw new AgentMonthlyBillingError('调整金额必须是大于 0 且最多两位小数的金额');
  }
  return parsed;
}

async function billIdentity(tx: Tx, billId: string) {
  const bill = await tx.agentMonthlyBill.findUnique({
    where: { id: billId },
    select: { id: true, agentUserId: true, period: true },
  });
  if (!bill) throw new AgentMonthlyBillNotFoundError();
  return bill;
}

export type ConfirmAgentMonthlyBillResult = {
  billId: string;
  status: AgentMonthlyBillStatus;
  totalAmount: string;
  confirmedAt: Date;
  paidAt: Date | null;
};

/**
 * Refreshes and freezes one bill under the global exclusive settlement gate.
 * A zero total is atomically confirmed, receipted for 0, and moved to PAID.
 * reviewToken 是管理员核对页面时的 agentBillReviewToken。重算后的内容与它不同时只保存
 * 更新后的草稿，不确认，抛出 AgentMonthlyBillReviewRequiredError。
 */
export async function confirmAgentMonthlyBill(
  billId: string,
  actor: AgentMonthlyBillActor,
  idempotencyKey: string,
  reviewToken: string,
): Promise<ConfirmAgentMonthlyBillResult> {
  assertAdmin(actor);
  const requestKey = normalizeIdempotencyKey(idempotencyKey);
  const outcome = await db.$transaction(async (tx): Promise<
    ConfirmAgentMonthlyBillResult | { reviewRequired: string }
  > => {
    // Required global order: cutoff -> agent-period -> bill -> request.
    await lockSettlementCutoffExclusive(tx);
    const identity = await billIdentity(tx, billId);
    await lockAgentPeriod(tx, identity.agentUserId, identity.period);
    await lockAgentBill(tx, billId);
    await lockAgentBillRequest(tx, 'confirm', requestKey);

    const current = await tx.agentMonthlyBill.findUnique({
      where: { id: billId },
      select: {
        id: true,
        agentUserId: true,
        period: true,
        status: true,
        totalAmount: true,
        confirmedAt: true,
        paidAt: true,
      },
    });
    if (!current) throw new AgentMonthlyBillNotFoundError();
    if (current.status !== AgentMonthlyBillStatus.DRAFT) {
      if (!current.confirmedAt) {
        throw new AgentMonthlyBillingError('账单确认或结清时间缺失，请联系管理员核对账单');
      }
      // 重复提交同一内容照常返回；内容不同说明管理员看到的不是已确认的账单。
      if ((await readAgentBillReviewToken(tx, billId)) !== reviewToken) {
        throw new InvalidAgentMonthlyBillTransitionError(
          '账单已确认，内容与当前页面不同，请刷新页面核对',
        );
      }
      return {
        billId: current.id,
        status: current.status,
        totalAmount: new Decimal(current.totalAmount).toFixed(2),
        confirmedAt: current.confirmedAt,
        paidAt: current.paidAt,
      };
    }

    const synchronized = await synchronizeDraftBillInTx(tx, {
      billId,
      agentUserId: current.agentUserId,
      period: current.period,
    });
    if ((await readAgentBillReviewToken(tx, billId)) !== reviewToken) {
      // 正常返回以保存更新后的草稿，管理员刷新后才能看到并核对新内容。
      return { reviewRequired: synchronized.totalAmount };
    }
    const total = new Decimal(synchronized.totalAmount);
    if (total.isNegative()) {
      throw new InvalidAgentMonthlyBillTransitionError(
        '账单净额为负，不能确认；剩余信用额应继续滚入下一开放月份',
      );
    }
    const confirmedAt = await databaseClockNow(tx);
    await tx.agentMonthlyBill.update({
      where: { id: billId },
      data: {
        status: AgentMonthlyBillStatus.CONFIRMED,
        confirmedById: actor.id,
        confirmedAt,
      },
      select: { id: true },
    });

    if (total.isZero()) {
      await tx.agentMonthlyBillReceipt.create({
        data: {
          billId,
          amount: '0.00',
          receivedAt: confirmedAt,
          paymentMethod: '零元自动结清',
          referenceNo: null,
          idempotencyKey: `auto-zero:${billId}`,
          recordedById: actor.id,
        },
        select: { id: true },
      });
      await tx.agentMonthlyBill.update({
        where: { id: billId },
        data: {
          status: AgentMonthlyBillStatus.PAID,
          paidById: actor.id,
          paidAt: confirmedAt,
        },
        select: { id: true },
      });
      return {
        billId,
        status: AgentMonthlyBillStatus.PAID,
        totalAmount: '0.00',
        confirmedAt,
        paidAt: confirmedAt,
      };
    }

    return {
      billId,
      status: AgentMonthlyBillStatus.CONFIRMED,
      totalAmount: total.toFixed(2),
      confirmedAt,
      paidAt: null,
    };
  });
  if ('reviewRequired' in outcome) {
    throw new AgentMonthlyBillReviewRequiredError(outcome.reviewRequired);
  }
  return outcome;
}

export type MarkAgentMonthlyBillPaidInput = {
  billId: string;
  idempotencyKey: string;
  paymentMethod?: string | null;
  referenceNo?: string | null;
};

export async function markAgentMonthlyBillPaid(
  input: MarkAgentMonthlyBillPaidInput,
  actor: AgentMonthlyBillActor,
): Promise<{
  billId: string;
  status: typeof AgentMonthlyBillStatus.PAID;
  amount: string;
  receivedAt: Date;
}> {
  assertAdmin(actor);
  const requestKey = normalizeIdempotencyKey(input.idempotencyKey);
  const paymentMethod = normalizeOptionalText(
    input.paymentMethod,
    100,
    '收款方式',
  );
  const referenceNo = normalizeOptionalText(input.referenceNo, 100, '流水号');

  return db.$transaction(async (tx) => {
    // 收款只改变已确认账单的收款状态，不改变候选工单、结算金额或草稿分摊。
    // 保留账期、账单和请求锁，同一账单的确认与收款仍顺序执行。
    const identity = await billIdentity(tx, input.billId);
    await lockAgentPeriod(tx, identity.agentUserId, identity.period);
    await lockAgentBill(tx, input.billId);
    await lockAgentBillRequest(tx, 'receipt', requestKey);

    const bill = await tx.agentMonthlyBill.findUnique({
      where: { id: input.billId },
      select: {
        status: true,
        totalAmount: true,
        receipt: {
          select: { amount: true, receivedAt: true, paymentMethod: true, referenceNo: true },
        },
      },
    });
    if (!bill) throw new AgentMonthlyBillNotFoundError();
    if (bill.status === AgentMonthlyBillStatus.PAID && bill.receipt) {
      // 资料相同属于重复提交，照常返回；不同说明本次资料没有保存，须告知已登记的内容。
      if (bill.receipt.paymentMethod !== paymentMethod || bill.receipt.referenceNo !== referenceNo) {
        throw new AgentMonthlyBillReceiptConflictError({
          amount: new Decimal(bill.receipt.amount).toFixed(2),
          receivedAt: bill.receipt.receivedAt,
          paymentMethod: bill.receipt.paymentMethod,
          referenceNo: bill.receipt.referenceNo,
        });
      }
      return {
        billId: input.billId,
        status: AgentMonthlyBillStatus.PAID,
        amount: new Decimal(bill.receipt.amount).toFixed(2),
        receivedAt: bill.receipt.receivedAt,
      };
    }
    if (bill.status !== AgentMonthlyBillStatus.CONFIRMED) {
      throw new InvalidAgentMonthlyBillTransitionError('只有已确认账单可以标记已收');
    }
    const amount = new Decimal(bill.totalAmount).toFixed(2);
    const receivedAt = await databaseClockNow(tx);
    await tx.agentMonthlyBillReceipt.create({
      data: {
        billId: input.billId,
        amount,
        receivedAt,
        paymentMethod,
        referenceNo,
        idempotencyKey: requestKey,
        recordedById: actor.id,
      },
      select: { id: true },
    });
    await tx.agentMonthlyBill.update({
      where: { id: input.billId },
      data: {
        status: AgentMonthlyBillStatus.PAID,
        paidById: actor.id,
        paidAt: receivedAt,
      },
      select: { id: true },
    });
    return {
      billId: input.billId,
      status: AgentMonthlyBillStatus.PAID,
      amount,
      receivedAt,
    };
  });
}

/** 抵扣（多收了，冲减应收，负数入账）或补收（少收了，追加应收，正数入账）；业主 2026-10-01 增加补收。 */
type AgentMonthlyBillAdjustmentDirection = 'CREDIT' | 'SURCHARGE';

export type CreateAgentMonthlyBillCreditInput = {
  expectedBillId: string;
  sourceItemId: string;
  direction: AgentMonthlyBillAdjustmentDirection;
  /** 正数金额；方向由 direction 决定。 */
  amount: string;
  reason: string;
  idempotencyKey: string;
};

async function allocateCreditsAcrossOpenDrafts(
  agentUserId: string,
  afterPeriod: string,
  creditId: string,
): Promise<{ billIds: string[]; allocation: CreditAllocationSummary }> {
  return db.$transaction(async (tx) => {
    await lockSettlementCutoffShared(tx);
    const drafts = await tx.agentMonthlyBill.findMany({
      where: {
        agentUserId,
        period: { gt: afterPeriod },
        status: AgentMonthlyBillStatus.DRAFT,
      },
      select: { id: true, period: true },
      orderBy: [{ period: 'asc' }, { id: 'asc' }],
    });
    await reflowDraftCreditsInTx(tx, agentUserId, drafts);
    // 重算的草稿不等于本笔已入账：补收可能因更早草稿或金额上限留待之后，抵扣可能只计入一部分。
    // 也不能只看草稿：中断后重试时，本笔可能已随账单确认计入。与来源明细共用同一合计口径。
    const credit = await tx.agentMonthlyBillCredit.findUniqueOrThrow({
      where: { id: creditId },
      select: {
        requestedAmount: true,
        allocations: { select: { amount: true, bill: { select: { status: true } } } },
      },
    });
    return { billIds: drafts.map((bill) => bill.id), allocation: creditAllocationSummary(credit) };
  });
}

/**
 * Persists the correction as an immutable root fact first. Allocation is a
 * separate transaction, so absence/failure of a future DRAFT never loses the
 * approved credit.
 * 分摊失败时抛出 AgentMonthlyBillAllocationUnfinishedError：记录已经保存，只能用
 * resumeAgentMonthlyBillCreditAllocation 继续计入，不能重新录入。
 */
export async function createAgentMonthlyBillCredit(
  input: CreateAgentMonthlyBillCreditInput,
  actor: AgentMonthlyBillActor,
): Promise<{
  creditId: string;
  requestedAmount: string;
  /** 本次重排过的草稿账单（用于刷新页面），不代表本笔都已计入。 */
  allocatedBillIds: string[];
  /** 本笔抵扣 / 补收是否已有金额计入后续账单（含已确认账单）。 */
  creditAllocated: boolean;
  /** 本笔金额分为已计入已确认账单、草稿暂计与待计入三部分。 */
  allocation: CreditAllocationSummary;
}> {
  assertAdmin(actor);
  const amount = positiveMoney(input.amount);
  const signed = input.direction === 'SURCHARGE' ? amount : amount.negated();
  const reason = input.reason.trim();
  if (reason.length < 1 || reason.length > 500) {
    throw new AgentMonthlyBillingError('调整原因必须为 1-500 字');
  }
  const requestKey = normalizeIdempotencyKey(input.idempotencyKey);

  const root = await db.$transaction(async (tx) => {
    await lockSettlementCutoffShared(tx);
    const source = await tx.agentMonthlyBillItem.findUnique({
      where: { id: input.sourceItemId },
      select: {
        id: true,
        billId: true,
        bill: {
          select: { agentUserId: true, period: true },
        },
      },
    });
    if (!source) throw new AgentMonthlyBillingError('来源工单不存在，请返回账单重新选择');
    if (source.billId !== input.expectedBillId) {
      throw new AgentMonthlyBillingError('来源工单不属于当前账单，请返回账单重新选择');
    }
    await lockAgentPeriod(tx, source.bill.agentUserId, source.bill.period);
    await lockAgentBill(tx, source.billId);
    await lockAgentBillRequest(tx, 'credit', requestKey);

    const replay = await tx.agentMonthlyBillCredit.findUnique({
      where: { idempotencyKey: requestKey },
      select: {
        id: true,
        sourceItemId: true,
        requestedAmount: true,
        reason: true,
      },
    });
    if (replay) {
      if (
        replay.sourceItemId !== input.sourceItemId ||
        !new Decimal(replay.requestedAmount).eq(signed) ||
        replay.reason !== reason
      ) {
        throw new AgentMonthlyBillingError('本次提交已失效，请刷新后重新录入');
      }
      return {
        creditId: replay.id,
        requestedAmount: new Decimal(replay.requestedAmount).toFixed(2),
        agentUserId: source.bill.agentUserId,
        sourcePeriod: source.bill.period,
      };
    }

    const freshSource = await tx.agentMonthlyBillItem.findUnique({
      where: { id: input.sourceItemId },
      select: {
        settledFeeSnapshot: true,
        bill: { select: { status: true } },
        credits: { select: { requestedAmount: true } },
      },
    });
    if (
      !freshSource ||
      (freshSource.bill.status !== AgentMonthlyBillStatus.CONFIRMED &&
        freshSource.bill.status !== AgentMonthlyBillStatus.PAID)
    ) {
      throw new InvalidAgentMonthlyBillTransitionError(
        '只能对已确认账单中的工单录入抵扣或补收',
      );
    }
    // 上一笔保存后分摊中断时，先完成它再录新的；用途是避免重复录入，与金额、原因是否相同无关。
    const [unfinished] = freshSource.credits.length > 0
      ? await findUnfinishedAdjustments({
        itemId: input.sourceItemId,
        agentUserId: source.bill.agentUserId,
        period: source.bill.period,
      }, tx)
      : [];
    if (unfinished) {
      throw new AgentMonthlyBillingError(
        `该工单有一笔${billAdjustmentKind(unfinished.requestedAmount)}已保存，尚未计入后续账单，请刷新页面完成计入后再录入`,
      );
    }
    // 与触发器 validate_agent_monthly_bill_credit 同一规则：结算金额加全部抵扣 / 补收后不能为负。
    const netAfter = freshSource.credits.reduce(
      (sum, credit) => sum.plus(credit.requestedAmount),
      new Decimal(freshSource.settledFeeSnapshot).plus(signed),
    );
    if (netAfter.isNegative()) {
      throw new AgentMonthlyBillingError('累计抵扣不能超过来源工单的结算金额（含已补收）');
    }
    if (input.direction === 'SURCHARGE') {
      // 补收一经写入不可改，必须保证它一定分摊得出去：按最坏情况——该销售所有尚未
      // 进入已确认账单的补收都落进同一张草稿——校验工单合计加补收不超过金额字段上限。
      // 同一销售的补收录入在此串行，避免并发请求读到同一个旧累计值。
      await lockAgentSurcharges(tx, source.bill.agentUserId);
      const [pendingCredits, earliestDraft] = await Promise.all([
        tx.agentMonthlyBillCredit.findMany({
          where: {
            requestedAmount: { gt: 0 },
            sourceItem: { bill: { agentUserId: source.bill.agentUserId } },
          },
          select: {
            requestedAmount: true,
            allocations: {
              where: { bill: { status: { not: AgentMonthlyBillStatus.DRAFT } } },
              select: { amount: true },
            },
          },
        }),
        tx.agentMonthlyBill.findFirst({
          where: {
            agentUserId: source.bill.agentUserId,
            status: AgentMonthlyBillStatus.DRAFT,
            period: { gt: source.bill.period },
          },
          orderBy: [{ period: 'asc' }, { id: 'asc' }],
          select: { memberSubtotal: true },
        }),
      ]);
      const pendingSurcharge = pendingCredits.reduce(
        (sum, credit) => credit.allocations.reduce(
          (left, allocation) => left.minus(allocation.amount.toString()),
          sum.plus(credit.requestedAmount.toString()),
        ),
        new Decimal(0),
      );
      const worstDraftTotal = new Decimal(earliestDraft?.memberSubtotal.toString() ?? '0')
        .plus(pendingSurcharge)
        .plus(signed);
      if (netAfter.gt(BILL_AMOUNT_MAX) || worstDraftTotal.gt(BILL_AMOUNT_MAX)) {
        throw new AgentMonthlyBillingError('补收金额过大，超出账单金额上限，请核对后重新录入');
      }
    }

    const created = await tx.agentMonthlyBillCredit.create({
      data: {
        sourceItemId: input.sourceItemId,
        requestedAmount: signed.toFixed(2),
        reason,
        idempotencyKey: requestKey,
        createdById: actor.id,
      },
      select: { id: true, requestedAmount: true },
    });
    return {
      creditId: created.id,
      requestedAmount: new Decimal(created.requestedAmount).toFixed(2),
      agentUserId: source.bill.agentUserId,
      sourcePeriod: source.bill.period,
    };
  });

  return allocateSavedCredit(root);
}

async function allocateSavedCredit(saved: {
  creditId: string;
  requestedAmount: string;
  agentUserId: string;
  sourcePeriod: string;
}) {
  try {
    const allocation = await allocateCreditsAcrossOpenDrafts(
      saved.agentUserId,
      saved.sourcePeriod,
      saved.creditId,
    );
    return {
      creditId: saved.creditId,
      requestedAmount: saved.requestedAmount,
      allocatedBillIds: allocation.billIds,
      creditAllocated: new Decimal(allocation.allocation.remaining).lt(allocation.allocation.requested),
      allocation: allocation.allocation,
    };
  } catch (cause) {
    throw new AgentMonthlyBillAllocationUnfinishedError(
      saved.creditId,
      billAdjustmentKind(saved.requestedAmount),
      { cause },
    );
  }
}

/** 为已保存的抵扣或补收重新分摊，不新增记录；重复执行结果相同。 */
export async function resumeAgentMonthlyBillCreditAllocation(
  input: { expectedBillId: string; creditId: string },
  actor: AgentMonthlyBillActor,
) {
  assertAdmin(actor);
  const credit = await db.agentMonthlyBillCredit.findUnique({
    where: { id: input.creditId },
    select: {
      id: true,
      requestedAmount: true,
      sourceItem: {
        select: { billId: true, bill: { select: { agentUserId: true, period: true } } },
      },
    },
  });
  if (!credit || credit.sourceItem.billId !== input.expectedBillId) {
    throw new AgentMonthlyBillingError('抵扣或补收记录不属于当前账单，请返回账单重新选择');
  }
  return allocateSavedCredit({
    creditId: credit.id,
    requestedAmount: new Decimal(credit.requestedAmount).toFixed(2),
    agentUserId: credit.sourceItem.bill.agentUserId,
    sourcePeriod: credit.sourceItem.bill.period,
  });
}

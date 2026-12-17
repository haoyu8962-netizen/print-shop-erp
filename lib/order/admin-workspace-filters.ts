// Shared by the Next workspace and the normal Node background worker.
// Keep this read/authorization layer free of Next-only runtime imports.
import {
  OrderBillingMode, OrderChangeRequestStatus, OrderCustomerChargeStatus,
  OrderItemQuoteDisposition, OrderPricingStatus, OrderQuotedFeeCompleteness, OrderSettlementType,
  OrderStatus, Prisma, Role,
} from '../../generated/prisma/client';
import { UnauthorizedError } from '../auth/errors';
import { shanghaiDayBoundary, todayShanghai } from '../dashboard/shanghai-clock';
import { buildOrderWhere, loadWorkerJobVersions } from './list-query';
import { overdueCutoff } from './promised-date';
import { FACTORY_CONFIRMATION_PENDING_STATUSES } from './factory-confirmation-preflight';
import { FULFILLMENT_PRICING_STATUSES } from './fulfillment-pricing-policy';
import { ORDER_PRINTABLE_STATUSES } from './print-eligibility';
import type { AdminOrderQueue, AdminOrderSignal, AdminOrderWorkspaceQuery } from './admin-workspace-query';

export type AdminOrdersActor = { id: string; role: Role };

export const ACTIVE_PROMISE_STATUSES = [
  OrderStatus.PENDING_FACTORY,
  OrderStatus.CONFIRMED,
  OrderStatus.ON_HOLD,
  OrderStatus.RELEASED,
  OrderStatus.FOILING,
  OrderStatus.PACKING,
  // Expand-migrate-contract 期间的历史行仍可读。
  OrderStatus.SUBMITTED,
  OrderStatus.SCHEDULING,
  OrderStatus.IN_PRODUCTION,
  OrderStatus.COMPLETED,
] as const;

export const PRODUCTION_STATUSES = [
  OrderStatus.CONFIRMED,
  OrderStatus.RELEASED,
  OrderStatus.FOILING,
  OrderStatus.PACKING,
  OrderStatus.SCHEDULING,
  OrderStatus.IN_PRODUCTION,
  OrderStatus.COMPLETED,
] as const;

export const PRINTABLE_STATUSES = ORDER_PRINTABLE_STATUSES;

export const DONE_STATUSES = [
  OrderStatus.SETTLED,
  OrderStatus.CANCELLED,
  OrderStatus.FINISHED,
] as const;

export const PENDING_CHANGE_WHERE = {
  changeRequests: {
    some: { status: OrderChangeRequestStatus.PENDING },
  },
} as const satisfies Prisma.OrderWhereInput;

export async function loadCurrentPrintOrderIds(
  client: Pick<Prisma.TransactionClient, '$queryRaw'>,
): Promise<string[]> {
  const rows = await client.$queryRaw<Array<{ id: string }>>`
    SELECT orders."id"
    FROM "Order" orders
    WHERE orders."status" IN (
      'RELEASED'::"OrderStatus",
      'FOILING'::"OrderStatus",
      'PACKING'::"OrderStatus"
    )
      AND (
        EXISTS (
          SELECT 1
          FROM "OrderPrintJob" request
          WHERE request."orderId" = orders."id"
            AND request."workOrderVersion" = orders."workOrderVersion"
            AND request."state" = 'PENDING'::"OrderPrintJobState"
            AND request."requestJobId" IS NULL
            AND NOT EXISTS (
              SELECT 1
              FROM "OrderPrintJob" resolution
              WHERE resolution."requestJobId" = request."id"
            )
        )
        OR NOT EXISTS (
          SELECT 1
          FROM "OrderPrintJob" request
          INNER JOIN "OrderPrintJob" resolution
            ON resolution."requestJobId" = request."id"
          WHERE request."orderId" = orders."id"
            AND request."workOrderVersion" = orders."workOrderVersion"
            AND request."state" = 'PENDING'::"OrderPrintJobState"
            AND request."requestJobId" IS NULL
            AND resolution."state" = 'PRINTED'::"OrderPrintJobState"
        )
      )
  `;
  return rows.map((row) => row.id);
}

/** 确认后费用又有变化、仍待管理员核价的工单；与 isFulfillmentPricingPending 判断一致。 */
const FULFILLMENT_PRICING_PENDING_WHERE = {
  status: { in: [...FULFILLMENT_PRICING_STATUSES] },
  settlementType: { not: OrderSettlementType.NO_CHARGE },
  pricingStatus: OrderPricingStatus.PENDING_ADMIN_CONFIRMATION,
} as const satisfies Prisma.OrderWhereInput;

/**
 * 费用不完整以保存的资料判断，不以零金额推断。报价不完整的工单不限状态，
 * 驳回或取消后仍不计入合计；确认后又待核价的工单，原报价也不再计入。
 */
export function adminIncompleteCustomerFeeWhere(): Prisma.OrderWhereInput {
  return {
    confirmedFee: null,
    settledFee: null,
    OR: [
      {
        quotedFeeCompleteness:
          OrderQuotedFeeCompleteness.EXCLUDES_MANUAL_ITEMS,
      },
      {
        items: {
          some: {
            quoteDisposition:
              OrderItemQuoteDisposition.MANUAL_PRICING_REQUIRED,
          },
        },
      },
      {
        customerCharges: {
          some: { status: OrderCustomerChargeStatus.PENDING_AMOUNT },
        },
      },
      FULFILLMENT_PRICING_PENDING_WHERE,
    ],
  };
}

/**
 * 管理员现在可以核价的工单：提交后费用不完整，或确认后费用又有变化。
 * 后者有待审核申请时须先处理申请，归入待审核变更。
 */
export function adminManualPricingWhere(): Prisma.OrderWhereInput {
  return {
    OR: [
      {
        status: { in: [...FACTORY_CONFIRMATION_PENDING_STATUSES] },
        ...adminIncompleteCustomerFeeWhere(),
      },
      {
        ...FULFILLMENT_PRICING_PENDING_WHERE,
        confirmedFee: null,
        settledFee: null,
        NOT: PENDING_CHANGE_WHERE,
      },
    ],
  };
}

/**
 * Confirmed work awaits the canonical production-release command. Legacy
 * SCHEDULING orders have already entered production, while SUBMITTED orders
 * still require factory confirmation. Pending changes must be decided first.
 * Membership is a workflow queue, not a replacement for release preflight.
 */
function pendingReleaseWhere(): Prisma.OrderWhereInput {
  return {
    status: OrderStatus.CONFIRMED,
    NOT: PENDING_CHANGE_WHERE,
  };
}

function printableWhere(): Prisma.OrderWhereInput {
  return {
    status: { in: [...PRINTABLE_STATUSES] },
  };
}

export function adminQueueWhere(
  queue: AdminOrderQueue,
): Prisma.OrderWhereInput {
  switch (queue) {
    case 'todo':
      return {
        OR: [
          {
            status: {
              in: [...FACTORY_CONFIRMATION_PENDING_STATUSES],
            },
          },
          adminManualPricingWhere(),
          pendingReleaseWhere(),
          PENDING_CHANGE_WHERE,
          { status: OrderStatus.ON_HOLD },
        ],
      };
    case 'print':
      // Prisma cannot express request.workOrderVersion = order.workOrderVersion.
      // Snapshot/export callers replace this superset with the correlated raw
      // predicate from loadCurrentPrintOrderIds.
      return printableWhere();
    case 'production':
      return {
        status: { in: [...PRODUCTION_STATUSES] },
        NOT: PENDING_CHANGE_WHERE,
      };
    case 'shipped':
      return { status: OrderStatus.SHIPPED };
    case 'done':
      return {
        // REJECTED 是可恢复的驳回态，不是完结。FINISHED 仅作历史兼容读。
        status: {
          in: [...DONE_STATUSES],
        },
      };
    case 'all':
      return {};
  }
}

export function adminSignalWhere(
  signal: AdminOrderSignal,
  now: Date = new Date(),
): Prisma.OrderWhereInput {
  switch (signal) {
    case 'pending-quantity':
      return { productionJobs: { some: { OR: [{ status: 'REQUESTED' }, { factReview: { is: { status: { in: ['OPEN', 'CONFLICT'] } } } }] } } };
    case 'pending-confirmation':
      return {
        status: {
          in: [...FACTORY_CONFIRMATION_PENDING_STATUSES],
        },
      };
    case 'pending-pricing':
      return adminManualPricingWhere();
    case 'pending-release':
      return pendingReleaseWhere();
    case 'pending-change':
      return PENDING_CHANGE_WHERE;
    case 'on-hold':
      return { status: OrderStatus.ON_HOLD };
    case 'overdue':
      return {
        status: { in: [...ACTIVE_PROMISE_STATUSES] },
        promisedDate: { lt: overdueCutoff(now) },
      };
    case 'due-today': {
      const { start, end } = shanghaiDayBoundary(todayShanghai(now));
      return {
        status: { in: [...ACTIVE_PROMISE_STATUSES] },
        promisedDate: { gte: start, lt: end },
      };
    }
  }
}

export function andWhere(...parts: Prisma.OrderWhereInput[]): Prisma.OrderWhereInput {
  return { AND: parts };
}

/** 按师傅查询时须传入 loadWorkerJobVersions 的结果，见 buildOrderWhere。 */
export function buildAdminWorkspaceBaseWhere(
  actor: AdminOrdersActor,
  query: AdminOrderWorkspaceQuery,
  workerJobVersions: readonly number[] = [],
): Prisma.OrderWhereInput {
  assertAdmin(actor);
  return andWhere(
    buildOrderWhere(actor, query.list.filters, workerJobVersions),
    ...(query.pendingWages ? [{ productionJobs: { some: { OR: [{ wages: { some: { amount: null } } }, { factReview: { is: { status: 'WAGES_DUE' } } }, { wageSupplements: { some: { status: 'DUE' } } }] } } }] : []),
    query.starred ? { stars: { some: { userId: actor.id } } } : {},
    query.unbilled
      ? {
          settlementType: OrderSettlementType.EXTERNAL_SALES,
          billingMode: OrderBillingMode.CHARGE,
          status: { in: [OrderStatus.SETTLED, OrderStatus.CANCELLED] },
          settledFee: { not: null },
          settledAt: { not: null },
          agentMonthlyBillItem: { is: null },
        }
      : {},
  );
}

export function buildAdminWorkspaceResultWhere(
  actor: AdminOrdersActor,
  query: AdminOrderWorkspaceQuery,
  now: Date = new Date(),
): Prisma.OrderWhereInput {
  return andWhere(
    buildAdminWorkspaceBaseWhere(actor, query),
    query.signal === 'pending-quantity' ? {} : adminQueueWhere(query.queue),
    query.signal ? adminSignalWhere(query.signal, now) : {},
  );
}

/** Resolve the durable-export predicate against the same current-version
 * print membership rule used by the interactive workspace snapshot. */
export async function resolveAdminWorkspaceResultWhere(
  actor: AdminOrdersActor,
  query: AdminOrderWorkspaceQuery,
  now: Date,
  client: Pick<Prisma.TransactionClient, '$queryRaw' | 'productionJob'>,
): Promise<Prisma.OrderWhereInput> {
  assertAdmin(actor);
  const queueWhere =
    query.signal === 'pending-quantity' ? {} : query.queue === 'print'
      ? { id: { in: await loadCurrentPrintOrderIds(client) } }
      : adminQueueWhere(query.queue);
  return andWhere(
    buildAdminWorkspaceBaseWhere(actor, query, await loadWorkerJobVersions(client, query.list.filters)),
    queueWhere,
    query.signal ? adminSignalWhere(query.signal, now) : {},
  );
}

export function assertAdmin(actor: AdminOrdersActor): void {
  if (actor.role !== Role.ADMIN) {
    throw new UnauthorizedError('管理端工单工作台仅对管理员开放');
  }
}

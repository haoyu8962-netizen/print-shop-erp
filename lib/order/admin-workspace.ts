import { orderShippingAvailability, orderShippingRecoveryHref } from './shipping-availability';
import { readProductionRouting, type ProductionRouting } from '../production/routing';
import { orderItemFigureLabels } from './item-figure';
import { inspectOrderProductionReadinessInTx } from './production-readiness';
import 'server-only';
import { adminOrderCraftTags, type AdminOrderCraftTag } from './admin-list-presentation';

import Decimal from 'decimal.js';
import {
  AgentMonthlyBillStatus,
  DesignFileType,
  OrderChangeRequestStatus,
  OrderCustomerChargeStatus,
  OrderPricingStatus,
  OrderPrintJobState,
  OrderStatus,
  OutsourceStatus,
  Prisma,
  ProductionOperationStatus,
  TaskStatus,
} from '../../generated/prisma/client';
import { paginationWindow } from '../admin/table';
import { isUnbilledOrder } from '../agent-monthly-billing/eligibility';
import { orderChangeRequestItemsSchema } from '../auth/schemas';
import { db } from '../db';
import { signDesignReadUrl } from '../oss/read-url';
import { orderItemPaperLabel } from '../rules/paper-label';
import {
  getWorkOrderProgressByOrderIds,
  type WorkOrderProgressProjection,
} from '../production/work-order-progress-query';
import { currentCustomerFee, hasIncompleteCustomerFee, type CurrentCustomerFee } from './current-customer-fee';
import { isFulfillmentPricingPending } from './fulfillment-pricing-policy';
import { buildOrderWhere, loadWorkerJobVersions } from './list-query';
import { applyOutsourceScope, collectOutsourceCraftIds, outsourceCoverageApplies, findUndercoveredOutsourceItems } from '../outsource/coverage';
import { promisedDaysLeft } from './promised-date';
import { packagingCountSummaries, proposedPackText } from './change-request-display';
import { formatYmd } from '../format/dates';
import { shippedShipmentViolation } from './change-request-shipment-guard';
import { canConfirmOrderPrinted } from './print-eligibility';
import {
  type FactoryConfirmationPriceDiff,
} from './change-request';
import {
  FACTORY_CONFIRMATION_PENDING_STATUSES,
  evaluateFactoryConfirmationPreflight,
  isAwaitingFactoryConfirmation,
  type FactoryConfirmationPreflight,
} from './factory-confirmation-preflight';
import {
  type AdminOrderQueue,
  type AdminOrderSignal,
  type AdminOrderWorkspaceQuery,
} from './admin-workspace-query';

import {
  ACTIVE_PROMISE_STATUSES, PRODUCTION_STATUSES, PRINTABLE_STATUSES, DONE_STATUSES,
  PENDING_CHANGE_WHERE, loadCurrentPrintOrderIds, adminIncompleteCustomerFeeWhere, adminManualPricingWhere,
  adminQueueWhere, adminSignalWhere, andWhere, buildAdminWorkspaceBaseWhere, assertAdmin,
  type AdminOrdersActor,
} from './admin-workspace-filters';
export {
  adminIncompleteCustomerFeeWhere, adminManualPricingWhere, adminQueueWhere,
  adminSignalWhere, buildAdminWorkspaceBaseWhere, buildAdminWorkspaceResultWhere,
  resolveAdminWorkspaceResultWhere, type AdminOrdersActor,
} from './admin-workspace-filters';

export type AdminOrderWorkspaceSummary = {
  orderCount: number;
  totalQuantity: number;
  effectiveFee: string;
  manualPricingCount: number;
  incompleteFeeExcludedCount: number;
  legacyFeeExcludedCount: number;
};

export type AdminOrderWorkspaceCounts = {
  queues: Record<AdminOrderQueue, number>;
  signals: Record<AdminOrderSignal, number>;
};

export type AdminOrderWorkspaceRow = {
  productionRouting?: ProductionRouting;
  canAssignProduction?: boolean;
  purpose?: import("./purpose").OrderPurposeValue;
  inlineOperations?: import('./admin-inline-types').AdminOrderInlineOperationsData | null;
  id: string;
  orderNo: string;
  revision: number;
  editVersion?: number;
  workOrderVersion: number;
  customName: string | null;
  remark?: string | null;
  submitter: { id: string; name: string };
  status: OrderStatus;
  statusSummary: string | null;
  /** 当前这次暂停；恢复生产时必须带回其编号。 */
  currentHold?: { id: string; reasonCode: string | null; reasonNote: string | null } | null;
  productionOwners?: string[];
  /** 当前版本待完成任务及其版本，批量完成生产时随确认一并提交。 */
  pendingProductionJobs?: Array<{ id: string; revision: number }>;
  productionReviews?: Array<{ id: string; label: string; workerName: string; version: number }>;
  pendingProductionWages?: boolean;
  /** 原日工资已结算、仍待补发的提成，每个任务的每位师傅一条。 */
  wagesDue?: Array<{ jobId: string; workerId: string; label: string; workerName: string; version: number }>;
  simpleProduction?: boolean;
  isUrgent: boolean;
  isStarred: boolean;
  createdAt: string;
  submittedAt: string | null;
  promisedDate: string | null;
  dueAlert: { kind: 'overdue' | 'due-soon'; days: number } | null;
  promisedDaysLeft?: number | null;
  shipDisabledReason?: string | null;
  /** 发货受阻时可处理该原因的位置；没有可定位的位置时为空。 */
  shipRecoveryHref?: string | null;
  itemCount: number;
  totalQuantity: number;
  craftSummary: string;
  craftTags?: AdminOrderCraftTag[];
  thumbnail: { url: string; fileName: string } | null;
  items: Array<{
    id: string;
    sequence: number;
    fig: number | null;
    name: string;
    quantity: number;
    specification: string | null;
    paper: string | null;
    crafts: string[];
    thumbnail: { url: string; fileName: string } | null;
  }>;
  fee: CurrentCustomerFee;
  feeStages: {
    quoted: string | null;
    confirmed: string | null;
    settled: string | null;
    active:
      | 'QUOTED'
      | 'CONFIRMED'
      | 'SETTLED'
      | 'PENDING'
      | 'LEGACY'
      | 'INCOMPLETE';
  };
  priceComparison: FactoryConfirmationPriceDiff | null;
  priceComparisonError: string | null;
  confirmationPreflight: FactoryConfirmationPreflight;
  capabilities: {
    confirm: boolean;
    reject: boolean;
    hold: boolean;
    resume: boolean;
    release: boolean;
    ship: boolean;
    settle: boolean;
    createPrint: boolean;
    markPrinted: boolean;
    reviewChange: boolean;
    completeProduction: boolean;
  };
  billing: {
    id: string;
    period: string;
    status: AgentMonthlyBillStatus;
  } | null;
  /** 应计入月账但还没有账单；与“仅未出账”筛选同一条件，免费重做始终为 false。 */
  unbilled?: boolean;
  pendingChangeRequest: {
    id: string;
    type: 'MODIFY' | 'CANCEL';
    reason: string;
    summary?: string | null;
    /** 已有地址发货时批准会被服务端拒绝（只能驳回）；界面据此隐藏批准入口。 */
    approvalBlockedReason?: string | null;
    createdAt: string;
  } | null;
  printPending: boolean;
  pendingPrintJobId: string | null;
  trackingNo: string | null;
  progress: {
    orderTotal: string;
    foilingProgress: string;
    packingProgress: string;
    foilingOverLimit: boolean;
    packingOverLimit: boolean;
    packingAhead: boolean;
    stagnant: boolean;
    stagnationDays: number;
    firstClaimedAt: string | null;
  };
  logs: Array<{
    id: string;
    action: string;
    remark: string | null;
    actorName: string;
    createdAt: string;
  }>;
};

export type AdminOrderWorkspacePage = {
  rows: AdminOrderWorkspaceRow[];
  total: number;
  page: number;
  pageSize: number;
  pageCount: number;
  counts: AdminOrderWorkspaceCounts;
  summary: AdminOrderWorkspaceSummary;
};

// This read owns a coherent list/count/fee snapshot. Bound its total duration
// locally; changing the global transaction default would also affect writes.
const ADMIN_WORKSPACE_READ_TIMEOUT_MS = 15_000;

export function resolveAdminPrintFacts(input: {
  status: OrderStatus;
  workOrderVersion: number;
  requests: readonly {
    id: string;
    workOrderVersion: number;
    resolution: { state: OrderPrintJobState } | null;
  }[];
}): {
  printPending: boolean;
  pendingPrintJobId: string | null;
  canCreatePrint: boolean;
  canMarkPrinted: boolean;
} {
  const printable = PRINTABLE_STATUSES.includes(
    input.status as (typeof PRINTABLE_STATUSES)[number],
  );
  const currentRequests = input.requests.filter(
    (request) => request.workOrderVersion === input.workOrderVersion,
  );
  const pendingRequest = currentRequests.find(
    (request) => request.resolution === null,
  );
  const hasPrinted = currentRequests.some(
    (request) => request.resolution?.state === OrderPrintJobState.PRINTED,
  );
  return {
    // A same-version reprint is represented by a new unresolved request next
    // to the immutable PRINTED receipt of an earlier request. That new request
    // must put the order back into the print queue.
    printPending: printable && (Boolean(pendingRequest) || !hasPrinted),
    pendingPrintJobId: pendingRequest?.id ?? null,
    canCreatePrint: printable && !pendingRequest,
    canMarkPrinted: Boolean(pendingRequest) && canConfirmOrderPrinted(input.status),
  };
}

async function loadAdminWorkspaceCounts(
  tx: Prisma.TransactionClient,
  baseWhere: Prisma.OrderWhereInput,
  currentPrintWhere: Prisma.OrderWhereInput,
  now: Date,
): Promise<AdminOrderWorkspaceCounts> {
  // Interactive transactions share one database connection. Promise.all does
  // not parallelize its SQL: group by the bounded status enum instead of
  // scanning the same filtered orders once for every queue and signal.
  const [allGroups, changeGroups, pricingGroups, print, overdue, dueToday, pendingQuantity] =
    await Promise.all([
      tx.order.groupBy({ by: ['status'], where: baseWhere, _count: { _all: true } }),
      tx.order.groupBy({
        by: ['status'],
        where: andWhere(baseWhere, PENDING_CHANGE_WHERE),
        _count: { _all: true },
      }),
      tx.order.groupBy({
        by: ['status'],
        where: andWhere(baseWhere, adminManualPricingWhere()),
        _count: { _all: true },
      }),
      tx.order.count({ where: andWhere(baseWhere, currentPrintWhere) }),
      tx.order.count({ where: andWhere(baseWhere, adminSignalWhere('overdue', now)) }),
      tx.order.count({ where: andWhere(baseWhere, adminSignalWhere('due-today', now)) }),
      tx.order.count({ where: andWhere(baseWhere, adminSignalWhere('pending-quantity', now)) }),
    ]);
  const allByStatus = new Map(allGroups.map((group) => [group.status, group._count._all]));
  const changeByStatus = new Map(changeGroups.map((group) => [group.status, group._count._all]));
  const countStatuses = (statuses: readonly OrderStatus[], counts = allByStatus) =>
    statuses.reduce((sum, status) => sum + (counts.get(status) ?? 0), 0);
  const pendingChange = changeGroups.reduce((sum, group) => sum + group._count._all, 0);
  const pendingPricing = pricingGroups.reduce((sum, group) => sum + group._count._all, 0);
  // 待办由三部分组成，互不重复：这些状态的全部工单、其他状态的待审核申请，以及其他状态
  // 没有待审核申请的待核价工单；须与 adminQueueWhere('todo') 一致。
  const todoStatuses: readonly OrderStatus[] = [
    ...FACTORY_CONFIRMATION_PENDING_STATUSES,
    OrderStatus.CONFIRMED,
    OrderStatus.ON_HOLD,
  ];
  const pricingOutsideTodoStatuses = pricingGroups.reduce((sum, group) => todoStatuses.includes(group.status) ? sum : sum + group._count._all, 0);
  return {
    queues: {
      todo: countStatuses(todoStatuses) + pendingChange - countStatuses(todoStatuses, changeByStatus) + pricingOutsideTodoStatuses,
      print,
      production: countStatuses(PRODUCTION_STATUSES) - countStatuses(PRODUCTION_STATUSES, changeByStatus),
      shipped: allByStatus.get(OrderStatus.SHIPPED) ?? 0,
      done: countStatuses(DONE_STATUSES),
      all: allGroups.reduce((sum, group) => sum + group._count._all, 0),
    },
    signals: {
      'pending-quantity': pendingQuantity,
      'pending-confirmation': countStatuses(FACTORY_CONFIRMATION_PENDING_STATUSES),
      'pending-pricing': pendingPricing,
      'pending-release': (allByStatus.get(OrderStatus.CONFIRMED) ?? 0) - (changeByStatus.get(OrderStatus.CONFIRMED) ?? 0),
      'pending-change': pendingChange,
      'on-hold': allByStatus.get(OrderStatus.ON_HOLD) ?? 0,
      overdue,
      'due-today': dueToday,
    },
  };
}

const adminOrderSelect = {
  purpose: true,
  settlementType: true,
  billingMode: true,
  settledAt: true,
  id: true,
  orderNo: true,
  revision: true,
  editVersion: true,
  workOrderVersion: true,
  priceRevision: true,
  updatedAt: true,
  customName: true,
  remark: true,
  status: true,
  isUrgent: true,
  totalAmount: true,
  quotedFee: true,
  confirmedFee: true,
  settledFee: true,
  quotedFeeCompleteness: true,
  createdAt: true,
  submittedAt: true,
  scheduledAt: true,
  promisedDate: true,
  pricingStatus: true,
  trackingNo: true,
  submitter: { select: { id: true, displayName: true } },
  _count: { select: { shipments: true,
    productionOperations: { where: { OR: [{ reports: { some: {} } }, { workOrderProgress: { some: {} } }, { carriedCompletedQty: { gt: 0 } }, { carriedWorkOrderProgressQty: { gt: 0 } }] } },
    productionProgressSteps: { where: { OR: [{ reports: { some: {} } }, { carriedCompletedQty: { gt: 0 } }] } },
  } },
  stars: { select: { userId: true } },
  items: {
    orderBy: { sequence: 'asc' },
    select: {
      id: true,
      sequence: true,
      fig: true,
      name: true,
      quantity: true,
      specification: true,
      paperType: true,
      paperWeightGsm: true,
      craft: true,
      crafts: true,
      quoteDisposition: true,
      tasks: { select: { status: true, completedQty: true, pieceworkAmount: true } },
      designs: {
        where: { fileType: DesignFileType.IMAGE },
        orderBy: [{ uploadedAt: 'desc' }, { id: 'desc' }],
        take: 1,
        select: { fileUrl: true, fileName: true },
      },
    },
  },
  customerCharges: {
    where: {
      status: {
        in: [OrderCustomerChargeStatus.PENDING_AMOUNT, OrderCustomerChargeStatus.ESTIMATED],
      },
    },
    select: { id: true, status: true },
  },
  changeRequests: {
    where: { status: OrderChangeRequestStatus.PENDING },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    take: 1,
    select: {
      id: true,
      type: true,
      reason: true,
      proposedChanges: true,
      createdAt: true,
    },
  },
  printJobs: {
    where: {
      state: OrderPrintJobState.PENDING,
      requestJobId: null,
    },
    orderBy: [{ workOrderVersion: 'desc' }, { createdAt: 'desc' }],
    select: {
      id: true,
      workOrderVersion: true,
      resolution: { select: { state: true } },
    },
  },
  agentMonthlyBillItem: {
    select: {
      bill: { select: { id: true, period: true, status: true } },
    },
  },
  // 最多 10 个地址；同时供运单号展示与「已有地址发货」闸口使用。
  shipments: {
    orderBy: [{ sequence: 'asc' }, { id: 'asc' }],
    select: { trackingNo: true, status: true },
  },
  workflowDecisions: {
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    take: 1,
    select: { id: true, reasonCode: true, reasonNote: true, toStatus: true },
  },
  simpleProduction: true,
  requiresOutsource: true,
  outsourceCraftIds: true,
  outsourceScopeVersion: true,
  productionJobs: { select: { id: true, revision: true, label: true, status: true, factReview: { select: { status: true } }, workerId: true, workerName: true, workOrderVersion: true, operationId: true, progressStepId: true, wages: { select: { amount: true } },
    wageSupplements: { where: { status: 'DUE' }, orderBy: { createdAt: 'asc' }, select: { workerId: true, worker: { select: { displayName: true } } } } } },
  productionOperations: {
    select: { id: true, workOrderVersion: true, status: true, operationType: true },
  },
  productionProgressSteps: {
    select: { id: true, workOrderVersion: true, status: true },
  },
  outsourceOrders: {
    select: { status: true, itemSnapshots: { select: { orderItemId: true, quantity: true } } },
  },
  logs: {
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    take: 8,
    select: {
      id: true,
      action: true,
      remark: true,
      createdAt: true,
      operator: { select: { displayName: true } },
    },
  },
} as const satisfies Prisma.OrderSelect;

type AdminOrderRecord = Prisma.OrderGetPayload<{
  select: typeof adminOrderSelect;
}>;

type AdminPrintFacts = ReturnType<typeof resolveAdminPrintFacts>;

type AdminOrderCapabilityFacts = {
  status: OrderStatus;
  hasPendingChange: boolean;
  manualPricing: boolean;
  confirmationPreflightOk: boolean;
  currentPricePreviewFailed?: boolean;
  confirmedFeePresent: boolean;
  pricingPending: boolean;
  hasShipment: boolean;
  hasLiveOutsource: boolean;
  hasOutsourceGap?: boolean;
  hasIncompleteProduction: boolean;
  printFacts: AdminPrintFacts;
  /** Single-owner production jobs of the current version (planned completion, DECISIONS 2026-10-01). */
  plannedCompletion?: { pendingJobs: number; requestedJobs: number; unassignedUnits: number };
};

/** 补登记的负责人提成记在核对记录中，补登或上调的提成记在待补发记录中；同一人只列一次。 */
function jobWagesDue(job: {
  id: string; label: string; workerId: string; workerName: string; workOrderVersion: number;
  factReview: { status: string } | null;
  wageSupplements: Array<{ workerId: string; worker: { displayName: string } }>;
}) {
  const names = new Map(job.factReview?.status === 'WAGES_DUE' ? [[job.workerId, job.workerName]] : []);
  for (const due of job.wageSupplements) if (!names.has(due.workerId)) names.set(due.workerId, due.worker.displayName);
  return [...names].map(([workerId, workerName]) => ({ jobId: job.id, workerId, workerName, label: job.label, version: job.workOrderVersion }));
}

/** Same current-version rule as lib/production/planned-completion loadPlannedCompletion. */
function plannedCompletionFacts(row: {
  workOrderVersion: number;
  productionJobs?: Array<{ status: string; workOrderVersion: number; operationId: string | null; progressStepId: string | null }>;
  productionOperations: Array<{ id: string; status: string; workOrderVersion: number; operationType: string }>;
  productionProgressSteps: Array<{ id: string; status: string; workOrderVersion: number }>;
}) {
  const jobs = (row.productionJobs ?? []).filter(job => job.workOrderVersion === row.workOrderVersion && job.status !== 'CANCELLED');
  const linked = new Set(jobs.flatMap(job => [job.operationId, job.progressStepId]).filter((id): id is string => !!id));
  const remaining = (unit: { id: string; status: string; workOrderVersion: number }) =>
    unit.workOrderVersion === row.workOrderVersion && (unit.status === 'PENDING' || unit.status === 'IN_PROGRESS') && !linked.has(unit.id);
  return {
    pendingJobs: jobs.filter(job => job.status === 'PENDING').length,
    requestedJobs: jobs.filter(job => job.status === 'REQUESTED').length,
    unassignedUnits: row.productionOperations.filter(op => op.operationType !== 'PACKING' && remaining(op)).length
      + row.productionProgressSteps.filter(remaining).length,
  };
}

type AdminOrderShippingFacts = Pick<AdminOrderCapabilityFacts, 'status' | 'pricingPending' | 'hasShipment' | 'hasLiveOutsource' | 'hasOutsourceGap' | 'hasIncompleteProduction' | 'hasPendingChange' | 'plannedCompletion'>;

function adminShippingInput(input: AdminOrderShippingFacts) {
  return {
    ...input,
    isAdministrator: true,
    isPricingPending: input.pricingPending,
    incompleteProductionCount: input.hasIncompleteProduction ? 1 : 0,
  };
}

export function resolveAdminOrderShipDisabledReason(input: AdminOrderShippingFacts): string | null {
  return orderShippingAvailability(adminShippingInput(input)).disabledReason;
}

/** 发货受阻时按原因定位到详情页上已渲染的处理位置；外协等跨页入口原样返回。 */
function resolveAdminOrderShipRecoveryHref(orderId: string, input: AdminOrderShippingFacts): string | null {
  const href = orderShippingRecoveryHref(adminShippingInput(input));
  return href?.startsWith('#') ? `/orders/${orderId}${href}` : href;
}

export function resolveAdminOrderCapabilities(input: AdminOrderCapabilityFacts): AdminOrderWorkspaceRow['capabilities'] {
  const awaitingFactory = isAwaitingFactoryConfirmation(input.status);
  const productionActive = new Set<OrderStatus>([
    OrderStatus.CONFIRMED,
    OrderStatus.RELEASED,
    OrderStatus.FOILING,
    OrderStatus.PACKING,
  ]).has(input.status);
  return {
    confirm:
      awaitingFactory &&
      !input.manualPricing &&
      input.confirmationPreflightOk &&
      !input.currentPricePreviewFailed,
    // 状态机与决策约束只允许待工厂确认的工单驳回；历史 SUBMITTED 只能确认或取消。
    reject: input.status === OrderStatus.PENDING_FACTORY && !input.hasPendingChange,
    hold: productionActive,
    resume:
      input.status === OrderStatus.ON_HOLD,
    release:
      (input.status === OrderStatus.CONFIRMED ||
        (awaitingFactory && input.confirmationPreflightOk && !input.manualPricing && !input.pricingPending)) && !input.hasPendingChange,
    ship: resolveAdminOrderShipDisabledReason(input) === null,
    settle:
      input.status === OrderStatus.SHIPPED &&
      input.confirmedFeePresent &&
      !input.hasPendingChange,
    // 业主 2026-10-02：「加入待打印」只用于已打印过的工单补打入队（单张与批量同一能力）；从未打印的
    // 当前版本本来就在待打印队列里，直接「打印」即可。
    createPrint: input.printFacts.canCreatePrint && !input.printFacts.printPending,
    // 业主 2026-10-02：点「打印」即记已打印。待打印（含下发时未建打印任务、从未打印过的当前版本）
    // 时提供「打印」入口，打印页关闭打印对话框后由服务端建任务并记已打印。
    markPrinted: input.printFacts.canMarkPrinted || input.printFacts.printPending,
    reviewChange: input.hasPendingChange,
    // Unassigned production and employment are re-checked by the server command.
    completeProduction:
      (input.status === OrderStatus.RELEASED || input.status === OrderStatus.FOILING || input.status === OrderStatus.PACKING) &&
      !input.hasPendingChange &&
      (input.plannedCompletion?.pendingJobs ?? 0) > 0 &&
      input.plannedCompletion?.requestedJobs === 0 &&
      input.plannedCompletion.unassignedUnits === 0,
  };
}

export async function loadAdminOrderWorkspace(
  actor: AdminOrdersActor,
  query: AdminOrderWorkspaceQuery,
  now: Date = new Date(),
  stagnationDays = 2,
): Promise<AdminOrderWorkspacePage> {
  assertAdmin(actor);

  const snapshot = await db.$transaction(
    async (tx) => {
      const baseWhere = buildAdminWorkspaceBaseWhere(actor, query, await loadWorkerJobVersions(tx, query.list.filters));
      // Prisma relation filters cannot compare the child version column with
      // the parent workOrderVersion. Resolve that correlated fact once inside
      // the same repeatable-read snapshot so superseded unresolved jobs never
      // create ghost members in queue/count/summary.
      const currentPrintOrderIds = await loadCurrentPrintOrderIds(tx);
      const currentPrintWhere: Prisma.OrderWhereInput = {
        id: { in: currentPrintOrderIds },
      };
      const selectedQueueWhere =
        query.signal === 'pending-quantity' ? {} : query.queue === 'print'
          ? currentPrintWhere
          : adminQueueWhere(query.queue);
      const resultWhere = andWhere(
        baseWhere,
        selectedQueueWhere,
        query.signal ? adminSignalWhere(query.signal, now) : {},
      );
      const counts = await loadAdminWorkspaceCounts(tx, baseWhere, currentPrintWhere, now);
      const total = query.signal
        ? await tx.order.count({ where: resultWhere })
        : counts.queues[query.queue];
      const window = paginationWindow(
        total,
        query.list.page,
        query.list.pageSize,
      );
      const [
        rows,
        quantity,
        manualPricingCount,
        incompleteFeeExcludedCount,
        legacyFeeExcludedCount,
        settled,
        confirmed,
        quoted,
      ] = await Promise.all([
        tx.order.findMany({
          where: resultWhere,
          select: adminOrderSelect,
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          skip: window.skip,
          take: window.take,
        }),
        tx.orderItem.aggregate({
          where: { order: resultWhere },
          _sum: { quantity: true },
        }),
        tx.order.count({
          where: andWhere(resultWhere, adminManualPricingWhere()),
        }),
        tx.order.count({
          where: andWhere(
            resultWhere,
            adminIncompleteCustomerFeeWhere(),
            { NOT: adminManualPricingWhere() },
          ),
        }),
        tx.order.count({
          where: andWhere(
            resultWhere,
            {
              settledFee: null,
              confirmedFee: null,
              quotedFee: null,
              totalAmount: { not: 0 },
            },
            { NOT: adminIncompleteCustomerFeeWhere() },
          ),
        }),
        tx.order.aggregate({
          where: andWhere(resultWhere, { settledFee: { not: null } }),
          _sum: { settledFee: true },
        }),
        tx.order.aggregate({
          where: andWhere(resultWhere, {
            settledFee: null,
            confirmedFee: { not: null },
          }),
          _sum: { confirmedFee: true },
        }),
        tx.order.aggregate({
          where: andWhere(
            resultWhere,
            {
              settledFee: null,
              confirmedFee: null,
              quotedFee: { not: null },
            },
            { NOT: adminIncompleteCustomerFeeWhere() },
          ),
          _sum: { quotedFee: true },
        }),
      ]);
      const [craftNames, progressByOrder] = await Promise.all([
        loadCraftNames(rows, tx),
        getWorkOrderProgressByOrderIds(
          rows.map((row) => row.id),
          tx,
        ),
      ]);
      const productionRouting = await readProductionRouting(tx, rows.map(row => row.id));
      return {
        productionRouting,
        rows,
        counts,
        total,
        window,
        totalQuantity: quantity._sum.quantity ?? 0,
        manualPricingCount,
        incompleteFeeExcludedCount,
        legacyFeeExcludedCount,
        effectiveFee: new Decimal(settled._sum.settledFee?.toString() ?? 0)
          .plus(confirmed._sum.confirmedFee?.toString() ?? 0)
          .plus(quoted._sum.quotedFee?.toString() ?? 0)
          .toFixed(2),
        craftNames,
        progressByOrder,
      };
    },
    {
      isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead,
      timeout: ADMIN_WORKSPACE_READ_TIMEOUT_MS,
    },
  );

  return {
    rows: snapshot.rows.map((row) =>
      withProductionRouting(mapAdminOrderRow(
        row,
        actor.id,
        snapshot.craftNames,
        snapshot.progressByOrder.get(row.id),
        now,
        stagnationDays,
      ), snapshot.productionRouting.get(row.id)),
    ),
    total: snapshot.total,
    page: snapshot.window.page,
    pageSize: snapshot.window.pageSize,
    pageCount: snapshot.window.pageCount,
    counts: snapshot.counts,
    summary: {
      orderCount: snapshot.total,
      totalQuantity: snapshot.totalQuantity,
      effectiveFee: snapshot.effectiveFee,
      manualPricingCount: snapshot.manualPricingCount,
      incompleteFeeExcludedCount: snapshot.incompleteFeeExcludedCount,
      legacyFeeExcludedCount: snapshot.legacyFeeExcludedCount,
    },
  };
}

export async function getAdminOrderByOrderNo(
  actor: AdminOrdersActor,
  orderNo: string,
  now: Date = new Date(),
  stagnationDays = 2,
): Promise<AdminOrderWorkspaceRow | null> {
  assertAdmin(actor);
  const normalized = orderNo.trim();
  if (!normalized || normalized.length > 128) return null;
  const loadSnapshot = () =>
    db.$transaction(
      async (tx) => {
        const row = await tx.order.findFirst({
          where: andWhere(buildOrderWhere(actor, emptyFilters()), {
            orderNo: normalized,
          }),
          select: adminOrderSelect,
        });
        if (!row) return null;
        // Prisma's pg adapter owns one client per interactive transaction.
        // Keep these reads sequential; concurrent client.query() calls are
        // deprecated by pg and will fail once pg@9 removes that behavior.
        const craftNames = await loadCraftNames([row], tx);
        const progressByOrder = await getWorkOrderProgressByOrderIds(
          [row.id],
          tx,
        );
        const readiness = isAwaitingFactoryConfirmation(row.status) || row.status === OrderStatus.CONFIRMED
          ? await inspectOrderProductionReadinessInTx(tx, row.id)
          : null;
        const routing = (await readProductionRouting(tx, [row.id])).get(row.id);
        return { row, craftNames, progressByOrder, readiness, routing };
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
    );
  const snapshot = await loadSnapshot();
  if (!snapshot) return null;
  const mapped = mapAdminOrderRow(snapshot.row, actor.id, snapshot.craftNames,
    snapshot.progressByOrder.get(snapshot.row.id), now, stagnationDays);
  if (!snapshot.readiness) return withProductionRouting(mapped, snapshot.routing);
  return withProductionRouting({
    ...mapped,
    confirmationPreflight: { ok: snapshot.readiness.ready, issues: snapshot.readiness.issues },
    capabilities: { ...mapped.capabilities, release: snapshot.readiness.ready, confirm: snapshot.readiness.ready },
  }, snapshot.routing);
}

function withProductionRouting(row: AdminOrderWorkspaceRow, routing?: ProductionRouting): AdminOrderWorkspaceRow {
  const canAssignProduction = row.canAssignProduction && routing?.kind === 'ASSIGN' && !row.pendingChangeRequest
    && (row.capabilities.release || ['RELEASED', 'FOILING', 'PACKING'].includes(row.status));
  const sampleReady = routing?.kind === 'SAMPLE' && row.capabilities.release && !row.shipDisabledReason;
  return { ...row, productionRouting: routing, canAssignProduction,
    ...(routing?.kind === 'BLOCKED' ? { confirmationPreflight: { ok: false, issues: routing.issues } } : {}),
    shipDisabledReason: sampleReady ? null : row.shipDisabledReason,
    shipRecoveryHref: sampleReady ? null : row.shipRecoveryHref,
    capabilities: { ...row.capabilities, release: false, ship: sampleReady || row.capabilities.ship } };
}

function emptyFilters(): AdminOrderWorkspaceQuery['list']['filters'] {
  return {
    statuses: [],
    kinds: [],
    shipmentStatuses: [],
    craftIds: [],
    foilColors: [],
    taskStatuses: [],
    machineTypes: [],
    outsourceStatuses: [],
  };
}

async function loadCraftNames(
  rows: readonly AdminOrderRecord[],
  client: Pick<Prisma.TransactionClient, 'craft'> = db,
): Promise<Map<string, { name: string; isOutsource: boolean }>> {
  const ids = [
    ...new Set(rows.flatMap((row) => row.items.flatMap((item) => item.crafts))),
  ];
  const crafts =
    ids.length === 0
      ? []
      : await client.craft.findMany({
          where: { id: { in: ids } },
          select: { id: true, name: true, isOutsource: true },
        });
  return new Map(crafts.map((craft) => [craft.id, { name: craft.name, isOutsource: craft.isOutsource }]));
}

function mapAdminOrderRow(
  row: AdminOrderRecord,
  actorId: string,
  craftNames: ReadonlyMap<string, { name: string; isOutsource: boolean }>,
  progress: WorkOrderProgressProjection | undefined,
  now: Date,
  stagnationDays: number,
): AdminOrderWorkspaceRow {
  const manualPricing = isAwaitingFactoryConfirmation(row.status) && hasIncompleteCustomerFee(row);
  const items = row.items.map((item) => {
    const design = item.designs[0];
    return {
      id: item.id,
      sequence: item.sequence,
      fig: item.fig,
      name: item.name,
      quantity: item.quantity,
      specification: item.specification,
      paper: orderItemPaperLabel(item.paperType, item.paperWeightGsm),
      crafts: item.crafts
        .map((id) => craftNames.get(id)?.name)
        .filter((name): name is string => Boolean(name)),
      thumbnail: design
        ? {
            url: signDesignReadUrl(design.fileUrl, process.env, { thumbnail: true }),
            fileName: design.fileName,
          }
        : null,
    };
  });
  const pendingChange = row.changeRequests[0];
  const printFacts = resolveAdminPrintFacts({
    status: row.status,
    workOrderVersion: row.workOrderVersion,
    requests: row.printJobs,
  });
  const { printPending, pendingPrintJobId } = printFacts;
  const fee = currentCustomerFee(row);
  const daysLeft = row.promisedDate
    ? promisedDaysLeft(row.promisedDate, now)
    : null;
  const dueAlert =
    row.promisedDate &&
    ACTIVE_PROMISE_STATUSES.includes(
      row.status as (typeof ACTIVE_PROMISE_STATUSES)[number],
    ) &&
    daysLeft !== null &&
    daysLeft <= 3
      ? daysLeft < 0
        ? { kind: 'overdue' as const, days: -daysLeft }
        : { kind: 'due-soon' as const, days: daysLeft }
      : null;
  const hasPendingChange = Boolean(pendingChange);
  const confirmationPreflight = evaluateFactoryConfirmationPreflight({
    status: row.status,
    itemQuantities: row.items.map((item) => item.quantity),
    pricingStatus: row.pricingStatus,
    confirmedFee: row.confirmedFee,
    totalAmount: row.totalAmount,
    pendingChangeRequestCount: row.changeRequests.length,
    manualPricingPending: manualPricing,
  }, { allowConfirmed: true });
  const currentProductionOperations = row.productionOperations.filter(
    (operation) => operation.workOrderVersion === row.workOrderVersion && (!row.simpleProduction || operation.operationType !== 'PACKING'),
  );
  const currentProductionProgressSteps = row.productionProgressSteps.filter(
    (step) => step.workOrderVersion === row.workOrderVersion,
  );
  // Mirror the normal detail page's expand/migrate/contract rule: current W2
  // operations are authoritative when present; otherwise read legacy tasks.
  const productionUnits =
    currentProductionOperations.length > 0
      ? [...currentProductionOperations, ...currentProductionProgressSteps]
      : [
          ...currentProductionProgressSteps,
          ...row.items.flatMap((item) => item.tasks),
        ];
  const incompleteProductionStatuses = new Set<string>([
    ProductionOperationStatus.PENDING,
    ProductionOperationStatus.IN_PROGRESS,
    TaskStatus.PENDING,
    TaskStatus.IN_PROGRESS,
  ]);
  const hasIncompleteProduction = productionUnits.some((unit) =>
    incompleteProductionStatuses.has(unit.status),
  );
  const hasLiveOutsource = row.outsourceOrders.some(
    (outsource) =>
      outsource.status === OutsourceStatus.SENT ||
      outsource.status === OutsourceStatus.IN_PROGRESS,
  );
  const firstClaimedAt = progress?.firstClaimedAt ?? null;
  const stagnant = isProductionStagnant({
    status: row.status,
    scheduledAt: row.scheduledAt,
    firstClaimedAt,
    // 扫码认领只能落在当前代次待开工/进行中的工序或进度步骤上；寄样单、改单后全部
    // 承接完成的新代次没有可认领对象，不算停滞（审计 L-13）。
    claimable: row.purpose !== 'SAMPLE_SHIPMENT' &&
      [...currentProductionOperations, ...currentProductionProgressSteps].some((unit) =>
        unit.status === ProductionOperationStatus.PENDING || unit.status === ProductionOperationStatus.IN_PROGRESS),
    now,
    stagnationDays,
  });
  const capabilityFacts: AdminOrderCapabilityFacts = {
    status: row.status,
    hasPendingChange,
    manualPricing,
    confirmationPreflightOk: confirmationPreflight.ok,
    confirmedFeePresent: row.confirmedFee !== null,
    pricingPending: row.pricingStatus === OrderPricingStatus.PENDING_ADMIN_CONFIRMATION,
    hasShipment: row._count.shipments > 0,
    hasLiveOutsource,
    hasOutsourceGap: outsourceCoverageApplies(row) && (
      !row.outsourceOrders.some(outsource => outsource.status !== OutsourceStatus.CANCELLED) ||
      findUndercoveredOutsourceItems(row.items,
        collectOutsourceCraftIds(applyOutsourceScope(row, [...craftNames].map(([id, craft]) => ({ id, isOutsource: craft.isOutsource })))),
        row.outsourceOrders.filter(outsource => outsource.status !== OutsourceStatus.CANCELLED)).length > 0
    ),
    hasIncompleteProduction,
    printFacts,
    ...(row.simpleProduction ? { plannedCompletion: plannedCompletionFacts(row) } : {}),
  };
  const samplePending = row.purpose === 'SAMPLE_SHIPMENT' && ['CONFIRMED', 'PENDING_FACTORY', 'SUBMITTED'].includes(row.status);
  const shipFacts = samplePending ? { ...capabilityFacts, status: OrderStatus.PACKING } : capabilityFacts;
  const shipChecked = samplePending || row.status === OrderStatus.PACKING || row.status === OrderStatus.COMPLETED
    || (row.simpleProduction && (row.status === OrderStatus.RELEASED || row.status === OrderStatus.FOILING));
  const shipDisabledReason = shipChecked ? resolveAdminOrderShipDisabledReason(shipFacts) : null;
  const currentJobs = (row.productionJobs ?? []).filter(job => job.workOrderVersion === row.workOrderVersion);
  const hasLegacyReports = !row.simpleProduction && ((row._count.productionOperations ?? 0) > 0 || (row._count.productionProgressSteps ?? 0) > 0 || row.items.some(item => item.tasks.some(task => task.status === 'COMPLETED' || task.status === 'IN_PROGRESS' || task.completedQty > 0 || Number(task.pieceworkAmount) > 0)));
  const canAssignProduction = !hasLegacyReports && (row.status !== 'CONFIRMED' || ['AUTO_CONFIRMED', 'ADMIN_CONFIRMED'].includes(row.pricingStatus)) && (['PENDING_FACTORY', 'SUBMITTED', 'CONFIRMED'].includes(row.status)
    || currentJobs.some(job => job.status === 'PENDING')
    || (!currentJobs.length && hasIncompleteProduction));
  return {
    canAssignProduction,
    simpleProduction: row.simpleProduction,
    productionOwners: [...new Set(currentJobs.map(job => job.workerName))],
    pendingProductionJobs: currentJobs.filter(job => job.status === 'PENDING').map(job => ({ id: job.id, revision: job.revision })),
    productionReviews: (row.productionJobs ?? []).filter(job => job.status === 'REQUESTED' || (job.factReview && ['OPEN', 'CONFLICT'].includes(job.factReview.status)))
      .map(job => ({ id: job.id, label: job.label, workerName: job.workerName, version: job.workOrderVersion })),
    pendingProductionWages: (row.productionJobs ?? []).some(job => job.wages.some(wage => wage.amount === null)),
    wagesDue: (row.productionJobs ?? []).flatMap(jobWagesDue),
    id: row.id,
    orderNo: row.orderNo,
    purpose: row.purpose,
    revision: row.revision,
    editVersion: row.editVersion,
    workOrderVersion: row.workOrderVersion,
    customName: row.customName,
    remark: row.remark,
    submitter: { id: row.submitter.id, name: row.submitter.displayName },
    status: row.status,
    statusSummary: statusSummary(
      row,
      manualPricing,
      printPending,
      confirmationPreflight,
      progress,
      stagnant,
      stagnationDays,
    ),
    currentHold: currentHold(row),
    isUrgent: row.isUrgent,
    isStarred: row.stars.some((star) => star.userId === actorId),
    createdAt: row.createdAt.toISOString(),
    submittedAt: row.submittedAt?.toISOString() ?? null,
    promisedDate: row.promisedDate?.toISOString().slice(0, 10) ?? null,
    dueAlert,
    promisedDaysLeft: ACTIVE_PROMISE_STATUSES.includes(
      row.status as (typeof ACTIVE_PROMISE_STATUSES)[number],
    ) || row.status === OrderStatus.REJECTED ? daysLeft : null,
    shipDisabledReason,
    shipRecoveryHref: shipDisabledReason ? resolveAdminOrderShipRecoveryHref(row.id, shipFacts) : null,
    itemCount: items.length,
    totalQuantity: row.items.reduce((sum, item) => sum + item.quantity, 0),
    craftTags: adminOrderCraftTags(row.items.map((item) => item.craft)),
    craftSummary:
      [...new Set(items.flatMap((item) => item.crafts))].join(' · ') ||
      '工艺待补',
    thumbnail:
      items.find((item) => item.thumbnail)?.thumbnail ?? null,
    items,
    fee,
    feeStages: {
      quoted: row.quotedFee?.toFixed(2) ?? null,
      confirmed: row.confirmedFee?.toFixed(2) ?? null,
      settled: row.settledFee?.toFixed(2) ?? null,
      active: fee.source,
    },
    priceComparison: null,
    priceComparisonError: null,
    confirmationPreflight,
    capabilities: resolveAdminOrderCapabilities(capabilityFacts),
    billing: row.agentMonthlyBillItem?.bill ?? null,
    unbilled: isUnbilledOrder(row),
    pendingChangeRequest: pendingChange
      ? {
          id: pendingChange.id,
          type: pendingChange.type,
          reason: pendingChange.reason,
          summary: pendingChange.type === 'MODIFY'
            ? summarizeAdminOrderChange(pendingChange.proposedChanges, row.items)
            : null,
          approvalBlockedReason: shippedShipmentViolation({
            phase: 'REVIEW',
            isCancellation: pendingChange.type === 'CANCEL',
            itemChangeCount: proposedItemChangeCount(pendingChange.proposedChanges),
            shipments: row.shipments,
          }),
          createdAt: pendingChange.createdAt.toISOString(),
        }
      : null,
    printPending,
    pendingPrintJobId,
    trackingNo:
      row.shipments.find((shipment) => shipment.trackingNo !== null)?.trackingNo?.trim() ||
      row.trackingNo?.trim() ||
      null,
    progress: {
      orderTotal: progress?.orderTotal ?? String(
        row.items.reduce((sum, item) => sum + item.quantity, 0),
      ),
      foilingProgress: progress?.foilingProgress ?? '0',
      packingProgress: progress?.packingProgress ?? '0',
      foilingOverLimit: progress?.foilingOverLimit ?? false,
      packingOverLimit: progress?.packingOverLimit ?? false,
      packingAhead: progress?.packingAhead ?? false,
      stagnant,
      stagnationDays,
      firstClaimedAt: firstClaimedAt?.toISOString() ?? null,
    },
    logs: row.logs.map((log) => ({
      id: log.id,
      action: log.action,
      remark: log.remark,
      actorName: log.operator.displayName,
      createdAt: log.createdAt.toISOString(),
    })),
  };
}

/** Project only validated business facts; malformed or legacy payloads keep the request reason. */
function proposedItemChangeCount(proposedChanges: unknown): number {
  if (!proposedChanges || typeof proposedChanges !== 'object' || !('items' in proposedChanges)) return 0;
  return Array.isArray(proposedChanges.items) ? proposedChanges.items.length : 0;
}

export function summarizeAdminOrderChange(
  proposedChanges: unknown,
  items: readonly Pick<AdminOrderWorkspaceRow['items'][number], 'id' | 'sequence' | 'fig' | 'quantity' | 'name' | 'specification'>[],
): string | null {
  if (!proposedChanges || typeof proposedChanges !== 'object' || !('items' in proposedChanges)) return null;
  const parsed = orderChangeRequestItemsSchema.safeParse(proposedChanges.items);
  if (!parsed.success) return null;
  const facts: string[] = [];
  const figureLabels = orderItemFigureLabels(items);
  if ('promisedDate' in proposedChanges && (proposedChanges.promisedDate === null || typeof proposedChanges.promisedDate === 'string')) facts.push(`交期调整为 ${formatYmd(proposedChanges.promisedDate, '未设置')}`);
  for (const change of parsed.data) {
    if (change.operation === 'ADD') {
      facts.push(`新增款式 ${change.quantity.toLocaleString('zh-CN')} 个`);
      continue;
    }
    const current = items.find((item) => item.id === change.itemId);
    if (!current) return null;
    const label = `第 ${figureLabels.get(current.id)} 款`;
    if (change.quantity !== undefined && change.quantity !== current.quantity) {
      facts.push(`${label}数量 ${current.quantity.toLocaleString('zh-CN')} → ${change.quantity.toLocaleString('zh-CN')}`);
    }
    const pack = proposedPackText(proposedChanges, change, undefined);
    if (pack) facts.push(`${label}${pack.label} ${pack.before} → ${pack.after}`);
    if ((change.specification !== undefined && change.specification !== current.specification) || change.targetProductId !== undefined || change.targetBlankIdentity !== undefined) {
      facts.push(`${label}调整规格`);
    }
    if (change.name !== undefined && change.name !== current.name) facts.push(`${label}修改名称`);
    if (change.frontFoilColors !== undefined || change.backFoilColors !== undefined || change.foilColors !== undefined) {
      facts.push(`${label}调整烫金颜色`);
    }
  }
  facts.push(...packagingCountSummaries(proposedChanges));
  if (facts.length === 0) return null;
  return `${facts.slice(0, 2).join('；')}${facts.length > 2 ? `；另 ${facts.length - 2} 项变更` : ''}`;
}

function currentHold(row: AdminOrderRecord): AdminOrderWorkspaceRow['currentHold'] {
  const decision = row.status === OrderStatus.ON_HOLD ? row.workflowDecisions[0] : undefined;
  return decision?.toStatus === OrderStatus.ON_HOLD
    ? { id: decision.id, reasonCode: decision.reasonCode, reasonNote: decision.reasonNote }
    : null;
}

function statusSummary(
  row: AdminOrderRecord,
  manualPricing: boolean,
  printPending: boolean,
  confirmationPreflight: FactoryConfirmationPreflight,
  progress: WorkOrderProgressProjection | undefined,
  stagnant: boolean,
  stagnationDays: number,
): string | null {
  if (progress?.foilingOverLimit || progress?.packingOverLimit) {
    return '⚠ 报工异常：进度超过工单数量，请查数据';
  }
  if (progress?.packingAhead) {
    return `⚠ 报工异常：打包 ${formatProgressQuantity(progress.packingProgress)} > 烫金 ${formatProgressQuantity(progress.foilingProgress)}`;
  }
  if (stagnant) {
    return `⚠ 生产停滞：下发满 ${stagnationDays} 天仍无有效扫码认领`;
  }
  const change = row.changeRequests[0];
  if (change) {
    return `${change.type === 'CANCEL' ? '取消申请' : '变更申请'}：${change.reason}`;
  }
  if (manualPricing) return '系统无法完整定价，待人工核价';
  // 暂停中的工单先说明暂停原因。
  if (row.status !== OrderStatus.ON_HOLD && isFulfillmentPricingPending(row)) return '费用有变化，待管理员核价';
  if (printPending) return '当前版本工单待打印';
  if (row.status === OrderStatus.ON_HOLD) {
    return row.workflowDecisions[0]?.reasonNote ?? '工单已暂停';
  }
  if (row.status === OrderStatus.REJECTED) {
    const decision = row.workflowDecisions[0];
    if (decision?.toStatus !== OrderStatus.REJECTED) return '等待销售补正后重新提交';
    const reason = decision.reasonCode === 'PAPER_OUT' ? '纸张库存不足'
      : decision.reasonCode === 'DESIGN_ERROR' ? '设计图有误'
      : decision.reasonCode === 'PRICE_PENDING' ? '费用待核定' : null;
    const note = decision.reasonNote?.trim();
    return `驳回：${[reason, note].filter((value, index, values) => value && values.indexOf(value) === index).join(' · ') || '等待销售补正后重新提交'}`;
  }
  if (isAwaitingFactoryConfirmation(row.status)) {
    return confirmationPreflight.ok
      ? '费用已核定'
      : `⚠ ${confirmationPreflight.issues.join('；')}`;
  }
  if (row.trackingNo) return `运单 ${row.trackingNo}`;
  return null;
}

function isProductionStagnant(input: {
  status: OrderStatus;
  scheduledAt: Date | null;
  firstClaimedAt: Date | null;
  claimable: boolean;
  now: Date;
  stagnationDays: number;
}): boolean {
  if (input.firstClaimedAt || !input.scheduledAt || !input.claimable) return false;
  if (
    input.status !== OrderStatus.RELEASED &&
    input.status !== OrderStatus.FOILING &&
    input.status !== OrderStatus.PACKING
  ) {
    return false;
  }
  const days = Math.max(1, Math.trunc(input.stagnationDays));
  return input.now.getTime() - input.scheduledAt.getTime() >= days * 86_400_000;
}

function formatProgressQuantity(value: string): string {
  const quantity = Number(value);
  return Number.isFinite(quantity)
    ? quantity.toLocaleString('zh-CN', { maximumFractionDigits: 3 })
    : value;
}

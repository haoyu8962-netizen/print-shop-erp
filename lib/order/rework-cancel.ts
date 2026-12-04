import 'server-only';
import { db } from '../db';
import { OrderKind, OrderSettlementType, OrderStatus, OutsourceStatus, ProductionOperationStatus, Role } from '../../generated/prisma/enums';
import type { Prisma } from '../../generated/prisma/client';
import { databaseClockNow } from '../background-jobs/clock';
import { lockSettlementCutoffShared } from '../finance/settlement-cutoff-lock';
import { assertProductionFactsReadyForChange, productionFactsToken } from '../production/fact-guards';
import { reportUsesTieredFoilWage } from '../salary/tiered-foil-report';
import { closeOrderForCancellationInTx } from './cancellation-kernel';
import { hasShippedShipment } from './change-request-shipment-guard';
import { isReworkCancelStatus } from './direct-cancel';
import { orderCascadeLockKey } from './locks';

/** 业主 2026-12-04 规则 3：免费重做单发货前管理员可直接取消，已产生的提成保留。 */
export class ReworkCancelError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ReworkCancelError';
  }
}

type CancelReworkOrderCommand = {
  orderId: string;
  reason: string;
  expectedRevision: number;
  expectedEditVersion: number;
  expectedWorkOrderVersion: number;
  expectedProductionFactsToken?: string;
  requestKey: string;
};

const UNFINISHED = [ProductionOperationStatus.PENDING, ProductionOperationStatus.IN_PROGRESS];
const LIVE_OUTSOURCE = [OutsourceStatus.SENT, OutsourceStatus.IN_PROGRESS];
const UNRESOLVED_FACT = ['OPEN', 'CONFLICT'];

async function tieredFoilReviewOperationIds(tx: Pick<Prisma.TransactionClient, 'productionOperation'>, orderId: string) {
  const operations = await tx.productionOperation.findMany({
    where: { orderId, status: { in: UNFINISHED } },
    select: { id: true, operationType: true, reports: { select: { unit: true, priceBook: { select: { rules: { select: { operationType: true, unit: true, smallOrderAmount: true } } } } } } },
  });
  return operations.filter(operation => operation.reports.some(report => reportUsesTieredFoilWage(operation.operationType, report))).map(operation => operation.id);
}

export async function cancelReworkOrder(input: CancelReworkOrderCommand, actor: { id: string; role: Role }) {
  if (actor.role !== Role.ADMIN) throw new ReworkCancelError('只有管理员可以取消重做单');
  return db.$transaction(async (tx) => {
    // Writes v2 settlement facts: the shared cutoff lock must be the first statement.
    await lockSettlementCutoffShared(tx);
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${orderCascadeLockKey(input.orderId)}))`;
    const order = await tx.order.findUnique({
      where: { id: input.orderId },
      select: { id: true, kind: true, settlementType: true, status: true, revision: true, editVersion: true, workOrderVersion: true, simpleProduction: true,
        shipments: { select: { status: true } },
        outsourceOrders: { where: { status: { in: LIVE_OUTSOURCE } }, select: { id: true } },
        changeRequests: { where: { status: 'PENDING' }, select: { id: true } } },
    });
    if (!order) throw new ReworkCancelError('工单不存在');
    if (order.status === OrderStatus.CANCELLED) {
      const replay = await tx.orderLog.findFirst({ where: { orderId: order.id, operatorId: actor.id, action: 'REWORK_CANCELLED',
        changedFields: { path: ['requestKey'], equals: input.requestKey } }, select: { id: true } });
      if (replay) return { id: order.id, status: OrderStatus.CANCELLED, idempotentReplay: true };
      throw new ReworkCancelError('重做单已取消');
    }
    if (order.kind !== OrderKind.REWORK || order.settlementType !== OrderSettlementType.NO_CHARGE) {
      throw new ReworkCancelError('只有免费重做单可以由管理员直接取消；收费工单请走取消申请');
    }
    if (order.revision !== input.expectedRevision || order.editVersion !== input.expectedEditVersion || order.workOrderVersion !== input.expectedWorkOrderVersion) {
      throw new ReworkCancelError('工单已更新，请刷新后重新取消');
    }
    if (hasShippedShipment(order.shipments)) throw new ReworkCancelError('重做单已有地址发货，不能取消');
    if (!isReworkCancelStatus(order.status)) throw new ReworkCancelError('重做单当前状态不能取消');
    if (order.changeRequests.length) throw new ReworkCancelError('请先处理该工单的待审核申请，再取消');
    await assertProductionFactsReadyForChange(tx, order.id, order);
    if (order.simpleProduction && input.expectedProductionFactsToken !== await productionFactsToken(tx, order.id)) {
      throw new ReworkCancelError('生产核对记录已变化，请刷新后重新确认取消');
    }
    if (order.outsourceOrders.length) throw new ReworkCancelError('工单存在已发出或进行中的外协单，请先处理外协');
    // Same rule as superseded generations: unfinished tiered-foil operations go to manual payroll review.
    const reviewIds = await tieredFoilReviewOperationIds(tx, order.id);
    if (reviewIds.length) await tx.productionOperation.updateMany({ where: { id: { in: reviewIds } }, data: { payrollReviewRequired: true } });
    const now = await databaseClockNow(tx);
    const closed = await closeOrderForCancellationInTx(tx, { order, fromStatus: order.status, settleFee: '0.00', now });
    // 业主 2026-12-04 规则 4：锁定日补登或上调的提成只在待补发里，同样计入保留提成。
    const [wages, supplements, reports, progressReports] = await Promise.all([
      tx.productionWage.count({ where: { job: { orderId: order.id } } }),
      tx.productionWageSupplement.count({ where: { job: { orderId: order.id } } }),
      tx.productionReport.count({ where: { operation: { orderId: order.id } } }),
      tx.productionProgressReport.count({ where: { progressStep: { orderId: order.id } } }),
    ]);
    await tx.orderLog.create({ data: { orderId: order.id, operatorId: actor.id, action: 'REWORK_CANCELLED', remark: `取消重做单：${input.reason}`,
      changedFields: { requestKey: input.requestKey, status: { before: order.status, after: OrderStatus.CANCELLED },
        settledFee: { before: null, after: '0.00' }, settledAt: { before: null, after: now.toISOString() },
        settlementContractVersion: { before: null, after: 2 }, ...closed, payrollReviewOperationIds: reviewIds,
        retainedProductionWages: wages + supplements, retainedWageSupplements: supplements, retainedProductionReports: reports, retainedProgressReports: progressReports } } });
    return { id: order.id, status: OrderStatus.CANCELLED, idempotentReplay: false };
  });
}


/** Read-only, lock-free preview for the confirmation; the command re-checks everything. */
export async function getReworkCancellationPreview(orderId: string) {
  const order = await db.order.findUniqueOrThrow({ where: { id: orderId }, select: { simpleProduction: true, workOrderVersion: true,
    outsourceOrders: { where: { status: { in: LIVE_OUTSOURCE } }, select: { id: true } },
    changeRequests: { where: { status: 'PENDING' }, select: { id: true } } } });
  const jobs = await db.productionJob.findMany({ where: { orderId }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], include: { factReview: true } });
  const current = jobs.filter(job => job.workOrderVersion === order.workOrderVersion);
  const unverifiedJobs = order.simpleProduction ? current.filter(job => job.status === 'PENDING'
    && !(job.factReview?.status === 'UNPRODUCED' && job.factReview.jobRevision === job.revision)).map(job => ({ id: job.id, workerName: job.workerName, label: job.label })) : [];
  const requestedJobs = order.simpleProduction ? jobs.filter(job => job.status === 'REQUESTED').length : 0;
  const openFactReviews = order.simpleProduction ? jobs.filter(job => job.factReview && UNRESOLVED_FACT.includes(job.factReview.status)).length : 0;
  const [wageRows, wageSupplements, retainedReports, retainedProgressReports, tieredFoilReviewCount, pendingOperations] = await Promise.all([
    db.productionWage.count({ where: { job: { orderId } } }),
    db.productionWageSupplement.count({ where: { job: { orderId } } }),
    db.productionReport.count({ where: { operation: { orderId } } }),
    db.productionProgressReport.count({ where: { progressStep: { orderId } } }),
    tieredFoilReviewOperationIds(db, orderId).then(ids => ids.length),
    db.productionOperation.count({ where: { orderId, status: { in: UNFINISHED } } }),
  ]);
  const blockedReason = order.changeRequests.length ? '该工单有待审核申请，请先处理后再取消'
    : requestedJobs ? '有生产数量待审批，请先核定数量'
      : openFactReviews ? '有历史生产待核对，请先完成核对'
        : unverifiedJobs.length ? `请先核实${unverifiedJobs.map(job => `${job.workerName}的${job.label}`).join('、')}是否已生产：已做请补登记，未做请标记未生产`
          : order.outsourceOrders.length ? '工单存在已发出或进行中的外协单，请先处理外协'
            : null;
  return {
    pendingJobs: current.filter(job => job.status === 'PENDING').length,
    completedJobs: jobs.filter(job => job.status === 'COMPLETED').length,
    unverifiedJobs,
    pendingOperations,
    retainedWages: wageRows + wageSupplements,
    retainedReports: retainedReports + retainedProgressReports,
    tieredFoilReviewCount,
    productionFactsToken: order.simpleProduction ? await productionFactsToken(db as unknown as Prisma.TransactionClient, orderId) : undefined,
    blockedReason,
  };
}

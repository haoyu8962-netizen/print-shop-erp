import { progressCraftIdsForReporter } from './progress-reporter-lane';
import Decimal from 'decimal.js';
import {
  DesignFileType,
  OrderStatus,
  PieceworkOperationType,
  ProductionOperationStatus,
  ProductionWorkOrderStage,
  Role,
} from '../../generated/prisma/enums';
import { db } from '../db';
import { orderItemFigure } from '../order/item-figure';
import {
  OperationReportingError,
} from './operation-reporting';
import { REPORTABLE_ORDER_STATUSES } from './reportable-order';
import { operationTypeForReporterAccount } from './reporter-operation-lane';
import { productionOperationPassCount } from './operation-quantity';
import {
  WORKER_ITEM_PAPER_SELECT,
  WORKER_ITEM_SPECIFICATION_SELECT,
  workerItemSpecificationLabel,
  type WorkerItemPaper,
  type WorkerItemSpecification,
} from './worker-item-facts';

/** 工序详情与师傅工单页的可见范围一致；暂停或结束的工单只读，能否报工由 orderStatus 判断。 */
const READABLE_SCAN_ORDER = { simpleProduction: false, status: { not: OrderStatus.SUBMITTED } };

export type ReporterOperationListItem = {
  id: string;
  orderId: string;
  orderNo: string;
  customName: string | null;
  isUrgent: boolean;
  promisedDate: Date | null;
  operationType: PieceworkOperationType;
  unit: string;
  status: ProductionOperationStatus;
  plannedCompletedQty: string;
  completedQty: string;
  defectQty: string;
  reworkQty: string;
  passCount: number;
  payrollPassCount: number;
  payrollRevision: number;
  sourceCount: number;
  sourceLabels?: string[];
  workOrderStage: ProductionWorkOrderStage;
  workOrderTotalQty: string;
  workOrderProgressQty: string;
};

export type ReporterOperationDetail = ReporterOperationListItem & {
  orderStatus: OrderStatus;
  packageRequirement: string | null;
  orderRemark: string | null;
  sources: Array<{
    sourceQty: string;
    item: null | {
      id: string;
      sequence: number;
      fig: number | null;
      name: string;
      quantity: number;
      frontFoilColors: string[];
      backFoilColors: string[];
      remark: string | null;
      designs: Array<{
        id: string;
        fileName: string;
        fileUrl: string;
      }>;
    } & WorkerItemSpecification & WorkerItemPaper;
    packagingGroup: null | {
      id: string;
      sequence: number;
      name: string | null;
      actualBagCount: number;
      lines: Array<{
        unitsPerBag: number;
        orderItem: { sequence: number; fig: number | null; name: string };
      }>;
    };
  }>;
};

export type ReporterProgressListItem = {
  id: string;
  orderId: string;
  orderNo: string;
  customName: string | null;
  isUrgent: boolean;
  promisedDate: Date | null;
  craftCode: string;
  craftName: string;
  status: ProductionOperationStatus;
  plannedQty: string;
  completedQty: string;
  defectQty: string;
  reworkQty: string;
  orderItemFigure: number;
  orderItemName: string;
};

export type ReporterProgressDetail = ReporterProgressListItem & {
  orderStatus: OrderStatus;
  packageRequirement: string | null;
  orderRemark: string | null;
  item: {
    id: string;
    sequence: number;
    name: string;
    quantity: number;
    remark: string | null;
    designs: Array<{
      id: string;
      fileName: string;
      fileUrl: string;
    }>;
  } & WorkerItemSpecification & WorkerItemPaper;
};

async function assertActiveProgressReporter(actor: {
  id: string;
  role: Role;
}): Promise<string[]> {
  const account = await db.user.findUnique({
    where: { id: actor.id },
    select: { id: true, role: true, isActive: true, workerType: true, machineType: true },
  });
  if (
    !account ||
    actor.role !== Role.WORKER ||
    account.role !== actor.role ||
    !account.isActive
  ) {
    throw new OperationReportingError(
      'ACCOUNT_NOT_AUTHORIZED',
      '报工账号无效或已停用',
    );
  }
  return progressCraftIdsForReporter(db, account);
}

/** 本人可报的无计薪进度工艺车道；任务列表的计数、分页与水合共用这一车道。 */
export function getProgressCraftIdsForReporter(actor: { id: string; role: Role }): Promise<string[]> {
  return assertActiveProgressReporter(actor);
}

function progressTotals(
  reports: Array<{
    completedQty: { toString(): string };
    defectQty: { toString(): string };
    reworkQty: { toString(): string };
  }>,
  carriedCompletedQty?: { toString(): string },
) {
  return {
    completedQty: reports
      .reduce(
        (total, report) => total.plus(report.completedQty.toString()),
        new Decimal(carriedCompletedQty?.toString() ?? 0),
      )
      .toString(),
    defectQty: reports
      .reduce(
        (total, report) => total.plus(report.defectQty.toString()),
        new Decimal(0),
      )
      .toString(),
    reworkQty: reports
      .reduce(
        (total, report) => total.plus(report.reworkQty.toString()),
        new Decimal(0),
      )
      .toString(),
  };
}

export async function getReporterOperationTypeOrNull(actor: {
  id: string;
  role: Role;
}): Promise<PieceworkOperationType | null> {
  const account = await db.user.findUnique({
    where: { id: actor.id },
    select: {
      id: true,
      role: true,
      isActive: true,
      workerType: true,
      machineType: true,
    },
  });
  if (!account || account.role !== actor.role || !account.isActive) {
    throw new OperationReportingError(
      'ACCOUNT_NOT_AUTHORIZED',
      '报工账号无效或已变更岗位',
    );
  }
  const operationType = operationTypeForReporterAccount(account);
  return operationType;
}

export async function getReporterOperationType(actor: {
  id: string;
  role: Role;
}) {
  const operationType = await getReporterOperationTypeOrNull(actor);
  if (!operationType) {
    throw new OperationReportingError(
      'ACCOUNT_NOT_AUTHORIZED',
      '当前账号没有可报工的固定工序岗位',
    );
  }
  return operationType;
}


function workOrderProgressForOperation(
  operationType: PieceworkOperationType,
  order: {
    workOrderVersion?: number;
    items?: Array<{ quantity: number }>;
    productionOperations?: Array<{ workOrderVersion: number; operationType: PieceworkOperationType; carriedWorkOrderProgressQty: { toString(): string } }>;
    productionWorkOrderProgress?: Array<{
      workOrderVersion: number;
      stage: ProductionWorkOrderStage;
      workOrderProgressQuantity: { toString(): string };
    }>;
  },
) {
  const stage =
    operationType === PieceworkOperationType.PACKING
      ? ProductionWorkOrderStage.PACKING
      : ProductionWorkOrderStage.FOILING;
  const orderTotal = (order.items ?? []).reduce(
    (total, item) => total.plus(item.quantity),
    new Decimal(0),
  );
  const completed = (order.productionWorkOrderProgress ?? [])
    .filter(
      (row) =>
        row.stage === stage &&
        row.workOrderVersion === order.workOrderVersion,
    )
    .reduce(
      (total, row) => total.plus(row.workOrderProgressQuantity.toString()),
      new Decimal(0),
    );
  const carried = (order.productionOperations ?? []).filter((row) => row.workOrderVersion === order.workOrderVersion && (row.operationType === PieceworkOperationType.PACKING) === (stage === ProductionWorkOrderStage.PACKING)).reduce((sum, row) => sum.plus(row.carriedWorkOrderProgressQty.toString()), new Decimal(0));
  return { stage, orderTotal, completed: completed.plus(carried) };
}

type ReporterOperationCard = Omit<ReporterOperationListItem, 'workOrderStage' | 'workOrderTotalQty' | 'workOrderProgressQty'>;

/**
 * Replacement portal feed. Visibility is the account's fixed operation lane,
 * not a ProductionTask.workerId assignment, candidate score, or machine load.
 */
export async function listProductionOperationsForReporter(
  actor: { id: string; role: Role },
  ids: string[],
  projection: 'cards',
): Promise<ReporterOperationCard[]>;
export async function listProductionOperationsForReporter(
  actor: { id: string; role: Role },
  ids?: string[],
): Promise<ReporterOperationListItem[]>;
export async function listProductionOperationsForReporter(
  actor: { id: string; role: Role },
  ids?: string[],
  projection?: 'cards',
): Promise<ReporterOperationCard[]> {
  const operationType = await getReporterOperationType(actor);

  const operations = await db.productionOperation.findMany({
    where: {
      ...(ids ? { id: { in: ids } } : {}),
      operationType,
      status: {
        in: [
          ProductionOperationStatus.PENDING,
          ProductionOperationStatus.IN_PROGRESS,
        ],
      },
      order: { simpleProduction: false, status: { in: REPORTABLE_ORDER_STATUSES } },
    },
    select: {
      id: true,
      orderId: true,
      workOrderVersion: true,
      operationType: true,
      unit: true,
      status: true,
      payrollPassCount: true,
      payrollRevision: true,
      plannedQty: true,
      carriedCompletedQty: true,
      createdAt: true,
      order: {
        select: {
          orderNo: true,
          customName: true,
          isUrgent: true,
          promisedDate: true,
          workOrderVersion: true,
          // 分页卡片展示本工序的完成数量，整张工单的进度另在完整列表和详情中计算。
          ...(projection === 'cards' ? {} : {
            items: { select: { quantity: true } },
            productionOperations: { where: { carriedWorkOrderProgressQty: { gt: 0 } }, select: { workOrderVersion: true, operationType: true, carriedWorkOrderProgressQty: true } },
            productionWorkOrderProgress: {
              select: {
                workOrderVersion: true,
                stage: true,
                workOrderProgressQuantity: true,
              },
            },
          }),
        },
      },
      sources: {
        select: {
          orderItem: {
            select: { frontFoilColors: true, backFoilColors: true, name: true, ...WORKER_ITEM_SPECIFICATION_SELECT },
          },
        },
      },
      reports: {
        select: {
          reportedCompletedQty: true,
          defectQty: true,
          reworkQty: true,
        },
      },
    },
    orderBy: [
      { order: { isUrgent: 'desc' } },
      { createdAt: 'asc' },
      { id: 'asc' },
    ],
  });

  return operations
    .filter(
      (operation) =>
        operation.workOrderVersion === operation.order.workOrderVersion,
    )
    .map((operation) => {
    const passCount = productionOperationPassCount(
      operation.operationType,
      operation.sources,
    );
    const completedQty = operation.reports.reduce(
      (total, report) => total.plus(report.reportedCompletedQty),
      new Decimal(operation.carriedCompletedQty?.toString() ?? 0),
    );
    const defectQty = operation.reports.reduce(
      (total, report) => total.plus(report.defectQty),
      new Decimal(0),
    );
    const reworkQty = operation.reports.reduce(
      (total, report) => total.plus(report.reworkQty),
      new Decimal(0),
    );
    const card = {
      sourceLabels: operation.sources.flatMap((source) => {
        if (!source.orderItem) return [];
        const specification = workerItemSpecificationLabel(source.orderItem);
        return [`${source.orderItem.name}${specification ? `（${specification}）` : ''}`];
      }),
      id: operation.id,
      orderId: operation.orderId,
      orderNo: operation.order.orderNo,
      customName: operation.order.customName,
      isUrgent: operation.order.isUrgent,
      promisedDate: operation.order.promisedDate,
      operationType: operation.operationType,
      unit: operation.unit,
      status: operation.status,
      plannedCompletedQty: new Decimal(operation.plannedQty.toString())
        .div(passCount)
        .toString(),
      completedQty: completedQty.toString(),
      defectQty: defectQty.toString(),
      reworkQty: reworkQty.toString(),
      passCount,
      payrollPassCount: operation.payrollPassCount ?? passCount,
      payrollRevision: operation.payrollRevision ?? 0,
      sourceCount: operation.sources.length,
    };
    if (projection === 'cards') return card;
    const workOrderProgress = workOrderProgressForOperation(
      operation.operationType,
      operation.order,
    );
    return {
      ...card,
      workOrderStage: workOrderProgress.stage,
      workOrderTotalQty: workOrderProgress.orderTotal.toString(),
      workOrderProgressQty: workOrderProgress.completed.toString(),
    } satisfies ReporterOperationListItem;
  });
}

/**
 * Detail visibility follows the same fixed operation lane as the queue. There
 * is deliberately no worker id, assignment, candidate or machine-load filter.
 */
export async function getProductionOperationForReporter(
  operationId: string,
  actor: { id: string; role: Role },
): Promise<ReporterOperationDetail | null> {
  const operationType = await getReporterOperationType(actor);
  const operation = await db.productionOperation.findFirst({
    where: { id: operationId, operationType, order: READABLE_SCAN_ORDER },
    select: {
      id: true,
      orderId: true,
      workOrderVersion: true,
      operationType: true,
      unit: true,
      status: true,
      payrollPassCount: true,
      payrollRevision: true,
      plannedQty: true,
      carriedCompletedQty: true,
      order: {
        select: {
          orderNo: true,
          customName: true,
          isUrgent: true,
          promisedDate: true,
          status: true,
          workOrderVersion: true,
          packageRequirement: true,
          remark: true,
          items: { select: { quantity: true } },
          productionOperations: { where: { carriedWorkOrderProgressQty: { gt: 0 } }, select: { workOrderVersion: true, operationType: true, carriedWorkOrderProgressQty: true } },
          productionWorkOrderProgress: {
            select: {
              workOrderVersion: true,
              stage: true,
              workOrderProgressQuantity: true,
            },
          },
        },
      },
      sources: {
        orderBy: { createdAt: 'asc' },
        select: {
          sourceQty: true,
          orderItem: {
            select: {
              id: true,
              sequence: true,
              fig: true,
              name: true,
              ...WORKER_ITEM_SPECIFICATION_SELECT,
              ...WORKER_ITEM_PAPER_SELECT,
              quantity: true,
              frontFoilColors: true,
              backFoilColors: true,
              remark: true,
              designs: {
                where: { fileType: DesignFileType.IMAGE },
                orderBy: { uploadedAt: 'asc' },
                select: { id: true, fileName: true, fileUrl: true },
              },
            },
          },
          packagingGroup: {
            select: {
              id: true,
              sequence: true,
              name: true,
              actualBagCount: true,
              lines: {
                orderBy: { orderItem: { sequence: 'asc' } },
                select: {
                  unitsPerBag: true,
                  orderItem: { select: { sequence: true, fig: true, name: true } },
                },
              },
            },
          },
        },
      },
      reports: {
        select: {
          reportedCompletedQty: true,
          defectQty: true,
          reworkQty: true,
        },
      },
    },
  });
  if (
    !operation ||
    operation.workOrderVersion !== operation.order.workOrderVersion
  ) {
    return null;
  }

  const passCount = productionOperationPassCount(
    operation.operationType,
    operation.sources,
  );
  const completedQty = operation.reports.reduce(
    (total, report) => total.plus(report.reportedCompletedQty),
    new Decimal(operation.carriedCompletedQty?.toString() ?? 0),
  );
  const defectQty = operation.reports.reduce(
    (total, report) => total.plus(report.defectQty),
    new Decimal(0),
  );
  const reworkQty = operation.reports.reduce(
    (total, report) => total.plus(report.reworkQty),
    new Decimal(0),
  );
  const workOrderProgress = workOrderProgressForOperation(
    operation.operationType,
    operation.order,
  );

  return {
    id: operation.id,
    orderId: operation.orderId,
    orderNo: operation.order.orderNo,
    customName: operation.order.customName,
    isUrgent: operation.order.isUrgent,
    promisedDate: operation.order.promisedDate,
    operationType: operation.operationType,
    unit: operation.unit,
    status: operation.status,
    plannedCompletedQty: new Decimal(operation.plannedQty.toString())
      .div(passCount)
      .toString(),
    completedQty: completedQty.toString(),
    defectQty: defectQty.toString(),
    reworkQty: reworkQty.toString(),
    passCount,
    payrollPassCount: operation.payrollPassCount ?? passCount,
    payrollRevision: operation.payrollRevision ?? 0,
    sourceCount: operation.sources.length,
    workOrderStage: workOrderProgress.stage,
    workOrderTotalQty: workOrderProgress.orderTotal.toString(),
    workOrderProgressQty: workOrderProgress.completed.toString(),
    orderStatus: operation.order.status,
    packageRequirement: operation.order.packageRequirement,
    orderRemark: operation.order.remark,
    sources: operation.sources.map((source) => ({
      sourceQty: source.sourceQty.toString(),
      item: source.orderItem,
      packagingGroup: source.packagingGroup,
    })),
  };
}

/** Active workers see progress in their configured craft lane, without personal assignment. */
export async function listProductionProgressForReporter(
  actor: { id: string; role: Role },
  ids?: string[],
): Promise<ReporterProgressListItem[]> {
  const craftIds = await assertActiveProgressReporter(actor);
  const steps = await db.productionProgressStep.findMany({
    where: {
      ...(ids ? { id: { in: ids } } : {}),
      craftId: { in: craftIds },
      status: {
        in: [
          ProductionOperationStatus.PENDING,
          ProductionOperationStatus.IN_PROGRESS,
        ],
      },
      order: { simpleProduction: false, status: { in: REPORTABLE_ORDER_STATUSES } },
    },
    select: {
      id: true,
      orderId: true,
      workOrderVersion: true,
      craftCode: true,
      craftName: true,
      status: true,
      plannedQty: true,
      carriedCompletedQty: true,
      createdAt: true,
      order: {
        select: {
          orderNo: true,
          customName: true,
          isUrgent: true,
          promisedDate: true,
          workOrderVersion: true,
        },
      },
      orderItem: { select: { sequence: true, fig: true, name: true } },
      reports: {
        select: { completedQty: true, defectQty: true, reworkQty: true },
      },
    },
    orderBy: [
      { order: { isUrgent: 'desc' } },
      { createdAt: 'asc' },
      { id: 'asc' },
    ],
  });

  return steps
    .filter((step) => step.workOrderVersion === step.order.workOrderVersion)
    .map((step) => ({
    id: step.id,
    orderId: step.orderId,
    orderNo: step.order.orderNo,
    customName: step.order.customName,
    isUrgent: step.order.isUrgent,
    promisedDate: step.order.promisedDate,
    craftCode: step.craftCode,
    craftName: step.craftName,
    status: step.status,
    plannedQty: step.plannedQty.toString(),
    ...progressTotals(step.reports, step.carriedCompletedQty),
    orderItemFigure: orderItemFigure(step.orderItem),
    orderItemName: step.orderItem.name,
  }));
}

/** Apply the same craft lane as the list, including direct URL reads. */
export async function getProductionProgressForReporter(
  progressStepId: string,
  actor: { id: string; role: Role },
): Promise<ReporterProgressDetail | null> {
  const craftIds = await assertActiveProgressReporter(actor);
  const step = await db.productionProgressStep.findFirst({
    where: { id: progressStepId, craftId: { in: craftIds }, order: READABLE_SCAN_ORDER },
    select: {
      id: true,
      orderId: true,
      workOrderVersion: true,
      craftCode: true,
      craftName: true,
      status: true,
      plannedQty: true,
      carriedCompletedQty: true,
      order: {
        select: {
          orderNo: true,
          customName: true,
          isUrgent: true,
          promisedDate: true,
          status: true,
          workOrderVersion: true,
          packageRequirement: true,
          remark: true,
        },
      },
      orderItem: {
        select: {
          id: true,
          sequence: true,
          fig: true,
          name: true,
          ...WORKER_ITEM_SPECIFICATION_SELECT,
          ...WORKER_ITEM_PAPER_SELECT,
          quantity: true,
          remark: true,
          designs: {
            where: { fileType: DesignFileType.IMAGE },
            orderBy: { uploadedAt: 'asc' },
            select: { id: true, fileName: true, fileUrl: true },
          },
        },
      },
      reports: {
        select: { completedQty: true, defectQty: true, reworkQty: true },
      },
    },
  });
  if (!step || step.workOrderVersion !== step.order.workOrderVersion) {
    return null;
  }

  return {
    id: step.id,
    orderId: step.orderId,
    orderNo: step.order.orderNo,
    customName: step.order.customName,
    isUrgent: step.order.isUrgent,
    promisedDate: step.order.promisedDate,
    craftCode: step.craftCode,
    craftName: step.craftName,
    status: step.status,
    plannedQty: step.plannedQty.toString(),
    ...progressTotals(step.reports, step.carriedCompletedQty),
    orderItemFigure: orderItemFigure(step.orderItem),
    orderItemName: step.orderItem.name,
    orderStatus: step.order.status,
    packageRequirement: step.order.packageRequirement,
    orderRemark: step.order.remark,
    item: step.orderItem,
  };
}

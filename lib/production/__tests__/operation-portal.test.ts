import Decimal from 'decimal.js';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MachineType,
  PieceworkOperationType,
  PieceworkRateUnit,
  ProductionOperationStatus,
  Role,
  WorkerType,
} from '../../../generated/prisma/enums';

const { dbMock } = vi.hoisted(() => ({
  dbMock: {
    user: { findUnique: vi.fn() },
    craft: { findMany: vi.fn() },
    productionOperation: { findMany: vi.fn(), findFirst: vi.fn() },
    productionProgressStep: { findMany: vi.fn(), findFirst: vi.fn() },
  },
}));

vi.mock('@/lib/db', () => ({ db: dbMock }));

import {
  getProductionOperationForReporter,
  getProductionProgressForReporter,
  listProductionOperationsForReporter,
  listProductionProgressForReporter,
} from '../operation-portal';

beforeEach(() => {
  dbMock.craft.findMany.mockReset().mockResolvedValue([{ id: 'craft-1' }]);
  dbMock.user.findUnique.mockReset().mockResolvedValue({
    id: 'packer-1',
    role: Role.WORKER,
    isActive: true,
    workerType: WorkerType.PACKER,
    machineType: null,
  });
  dbMock.productionOperation.findMany.mockReset().mockResolvedValue([
    {
      id: 'packing-1',
      orderId: 'order-1',
      workOrderVersion: 1,
      operationType: PieceworkOperationType.PACKING,
      unit: PieceworkRateUnit.PER_BAG,
      status: ProductionOperationStatus.IN_PROGRESS,
      plannedQty: new Decimal(12),
      createdAt: new Date('2026-08-28T00:00:00.000Z'),
      order: {
        orderNo: 'GD-1',
        customName: null,
        isUrgent: true,
        promisedDate: null,
        workOrderVersion: 1,
      },
      sources: [{ orderItem: null }],
      reports: [
        {
          reportedCompletedQty: new Decimal(5),
          defectQty: new Decimal(1),
          reworkQty: new Decimal(2),
        },
      ],
    },
  ]);
  dbMock.productionOperation.findFirst.mockReset().mockResolvedValue(null);
  dbMock.productionProgressStep.findMany.mockReset().mockResolvedValue([]);
  dbMock.productionProgressStep.findFirst.mockReset().mockResolvedValue(null);
});

describe('no-pay production progress portal', () => {
  it('无计件岗位只读取其工艺车道进度', async () => {
    dbMock.user.findUnique.mockResolvedValue({
      id: 'glue-1',
      workerType: WorkerType.MACHINE,
      machineType: MachineType.GLUE,
      role: Role.WORKER,
      isActive: true,
    });
    dbMock.productionProgressStep.findMany.mockResolvedValue([
      {
        id: 'progress-1',
        orderId: 'order-1',
        workOrderVersion: 1,
        craftCode: 'GLUING',
        craftName: '粘封',
        status: ProductionOperationStatus.IN_PROGRESS,
        plannedQty: new Decimal(100),
        createdAt: new Date('2026-08-28T00:00:00.000Z'),
        order: {
          orderNo: 'GD-1',
          customName: null,
          isUrgent: false,
          promisedDate: null,
          workOrderVersion: 1,
        },
        orderItem: { sequence: 1, name: '款式一' },
        reports: [
          {
            completedQty: new Decimal(40),
            defectQty: new Decimal(2),
            reworkQty: new Decimal(1),
          },
        ],
      },
    ]);

    await expect(
      listProductionProgressForReporter({
        id: 'glue-1',
        role: Role.WORKER,
      }),
    ).resolves.toEqual([
      expect.objectContaining({
        id: 'progress-1',
        craftCode: 'GLUING',
        completedQty: '40',
        defectQty: '2',
        reworkQty: '1',
      }),
    ]);
    const where = dbMock.productionProgressStep.findMany.mock.calls[0]![0]
      .where;
    expect(where.craftId).toEqual({ in: ['craft-1'] });
  });

  it('无计件详情同时限定步骤 id 和工艺车道，保留款式生产信息', async () => {
    dbMock.productionProgressStep.findFirst.mockResolvedValue({
      id: 'progress-1',
      orderId: 'order-1',
      workOrderVersion: 1,
      craftCode: 'GLUING',
      craftName: '粘封',
      status: ProductionOperationStatus.PENDING,
      plannedQty: new Decimal(100),
      order: {
        orderNo: 'GD-1',
        customName: null,
        isUrgent: false,
        promisedDate: null,
        workOrderVersion: 1,
        packageRequirement: null,
        remark: null,
      },
      orderItem: {
        id: 'item-1',
        sequence: 1,
        name: '款式一',
        specification: '80x115',
        paperType: '艳闪',
        quantity: 100,
        remark: null,
        designs: [],
      },
      reports: [],
    });

    await expect(
      getProductionProgressForReporter('progress-1', {
        id: 'packer-1',
        role: Role.WORKER,
      }),
    ).resolves.toMatchObject({
      id: 'progress-1',
      craftName: '粘封',
      plannedQty: '100',
      item: { id: 'item-1', sequence: 1 },
    });
    expect(dbMock.productionProgressStep.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ id: 'progress-1', craftId: { in: ['craft-1'] } }) }),
    );
    expect(
      JSON.stringify(dbMock.productionProgressStep.findFirst.mock.calls[0]),
    ).not.toMatch(/worker|machine|capabilit/iu);
  });
});

describe('getProductionOperationForReporter', () => {
  it('scopes detail to the fixed operation lane without worker assignment', async () => {
    dbMock.productionOperation.findFirst.mockResolvedValue({
      id: 'packing-1',
      orderId: 'order-1',
      workOrderVersion: 1,
      operationType: PieceworkOperationType.PACKING,
      unit: PieceworkRateUnit.PER_BAG,
      status: ProductionOperationStatus.IN_PROGRESS,
      plannedQty: new Decimal(12),
      order: {
        orderNo: 'GD-1',
        customName: null,
        isUrgent: false,
        promisedDate: null,
        workOrderVersion: 1,
        packageRequirement: null,
        remark: null,
      },
      sources: [],
      reports: [],
    });

    await expect(
      getProductionOperationForReporter('packing-1', {
        id: 'packer-1',
        role: Role.WORKER,
      }),
    ).resolves.toMatchObject({
      id: 'packing-1',
      operationType: PieceworkOperationType.PACKING,
      plannedCompletedQty: '12',
    });
    const where = dbMock.productionOperation.findFirst.mock.calls[0]![0].where;
    expect(where).toEqual({
      id: 'packing-1',
      operationType: PieceworkOperationType.PACKING,
      order: { simpleProduction: false, status: { not: 'SUBMITTED' } },
    });
    expect(JSON.stringify(where)).not.toContain('workerId');
  });

  it('returns null for an operation from an obsolete work-order version', async () => {
    dbMock.productionOperation.findFirst.mockResolvedValue({
      id: 'packing-v1',
      orderId: 'order-1',
      workOrderVersion: 1,
      operationType: PieceworkOperationType.PACKING,
      unit: PieceworkRateUnit.PER_BAG,
      status: ProductionOperationStatus.PENDING,
      plannedQty: new Decimal(12),
      order: {
        orderNo: 'GD-1',
        customName: null,
        isUrgent: false,
        promisedDate: null,
        workOrderVersion: 2,
        packageRequirement: null,
        remark: null,
      },
      sources: [],
      reports: [],
    });

    await expect(
      getProductionOperationForReporter('packing-v1', {
        id: 'packer-1',
        role: Role.WORKER,
      }),
    ).resolves.toBeNull();
  });
});

describe('listProductionOperationsForReporter', () => {
  it('分页卡片只读取工单展示字段，完整列表仍计算本版工单合计', async () => {
    const actor = { id: 'worker-1', role: Role.WORKER };
    dbMock.user.findUnique.mockResolvedValue({
      ...actor, isActive: true, workerType: WorkerType.MACHINE, machineType: MachineType.HAND_PRESS,
    });
    const operation = {
      id: 'foil-2', orderId: 'order-1', workOrderVersion: 2, operationType: PieceworkOperationType.PARTIAL,
      unit: PieceworkRateUnit.PER_PASS, status: ProductionOperationStatus.IN_PROGRESS,
      plannedQty: new Decimal(240), carriedCompletedQty: new Decimal('3.25'), payrollPassCount: 3, payrollRevision: 1,
      order: { orderNo: 'GD-1', customName: '双面', isUrgent: true, promisedDate: null, workOrderVersion: 2 },
      sources: [{ orderItem: { frontFoilColors: ['亚金'], backFoilColors: ['红金'], name: '喜帖', specification: 'A5' } }],
      reports: [{ reportedCompletedQty: new Decimal('7.75'), defectQty: new Decimal(1), reworkQty: new Decimal(2) }],
    };
    const ids = [operation.id, 'foil-1'];
    dbMock.productionOperation.findMany.mockResolvedValueOnce([operation, { ...operation, id: 'foil-1', workOrderVersion: 1 }]);
    const cards = await listProductionOperationsForReporter(actor, ids, 'cards');
    const read = dbMock.productionOperation.findMany.mock.calls[0]![0];
    expect(read.where.id).toEqual({ in: ids });
    expect(read.where.operationType).toBe(PieceworkOperationType.PARTIAL);
    expect(read.select.order.select).toEqual({
      orderNo: true, customName: true, isUrgent: true, promisedDate: true, workOrderVersion: true,
    });
    expect(cards).toEqual([{
      id: 'foil-2', orderId: 'order-1', orderNo: 'GD-1', customName: '双面', isUrgent: true, promisedDate: null,
      operationType: 'PARTIAL', unit: 'PER_PASS', status: 'IN_PROGRESS', plannedCompletedQty: '120', completedQty: '11',
      defectQty: '1', reworkQty: '2', passCount: 2, payrollPassCount: 3, payrollRevision: 1,
      sourceCount: 1, sourceLabels: ['喜帖（A5）'],
    }]);

    dbMock.productionOperation.findMany.mockResolvedValueOnce([{
      ...operation,
      order: {
        ...operation.order, items: [{ quantity: 120 }, { quantity: 30 }],
        productionOperations: [{ workOrderVersion: 2, operationType: 'PARTIAL', carriedWorkOrderProgressQty: new Decimal(3) }],
        productionWorkOrderProgress: [
          { workOrderVersion: 2, stage: 'FOILING', workOrderProgressQuantity: new Decimal(7) },
          { workOrderVersion: 1, stage: 'FOILING', workOrderProgressQuantity: new Decimal(100) },
        ],
      },
    }]);
    const full = await listProductionOperationsForReporter(actor, ids);
    expect(full).toEqual([{ ...cards[0], workOrderStage: 'FOILING', workOrderTotalQty: '150', workOrderProgressQty: '10' }]);
    const select = dbMock.productionOperation.findMany.mock.calls[1]![0].select.order.select;
    expect(select.items).toEqual({ select: { quantity: true } });
    expect(select.productionOperations.select.carriedWorkOrderProgressQty).toBe(true);
    expect(select.productionWorkOrderProgress.select.workOrderProgressQuantity).toBe(true);
  });

  it('分页卡片查询前再次确认师傅账号仍在使用', async () => {
    dbMock.user.findUnique.mockResolvedValue({ role: Role.WORKER, isActive: false });
    await expect(listProductionOperationsForReporter({ id: 'packer-1', role: Role.WORKER }, ['packing-1'], 'cards'))
      .rejects.toMatchObject({ code: 'ACCOUNT_NOT_AUTHORIZED' });
    expect(dbMock.productionOperation.findMany).not.toHaveBeenCalled();
  });

  it('lists the fixed account lane without a worker/order assignment filter', async () => {
    await expect(
      listProductionOperationsForReporter({ id: 'packer-1', role: Role.WORKER }),
    ).resolves.toEqual([
      expect.objectContaining({
        id: 'packing-1',
        operationType: PieceworkOperationType.PACKING,
        plannedCompletedQty: '12',
        completedQty: '5',
        defectQty: '1',
        reworkQty: '2',
        passCount: 1,
      }),
    ]);
    expect(dbMock.productionOperation.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          operationType: PieceworkOperationType.PACKING,
        }),
      }),
    );
    const where = dbMock.productionOperation.findMany.mock.calls[0]![0].where;
    expect(JSON.stringify(where)).not.toContain('workerId');
    expect(JSON.stringify(where)).not.toContain('machineType');
  });

  it('rejects an inactive account before querying operations', async () => {
    dbMock.user.findUnique.mockResolvedValue({
      id: 'packer-1',
      role: Role.WORKER,
      isActive: false,
      workerType: WorkerType.PACKER,
      machineType: null,
    });
    await expect(
      listProductionOperationsForReporter({ id: 'packer-1', role: Role.WORKER }),
    ).rejects.toMatchObject({ code: 'ACCOUNT_NOT_AUTHORIZED' });
    expect(dbMock.productionOperation.findMany).not.toHaveBeenCalled();
  });

  it('omits obsolete generations from the worker queue', async () => {
    dbMock.productionOperation.findMany.mockResolvedValue([
      {
        id: 'packing-v1',
        orderId: 'order-1',
        workOrderVersion: 1,
        operationType: PieceworkOperationType.PACKING,
        unit: PieceworkRateUnit.PER_BAG,
        status: ProductionOperationStatus.PENDING,
        plannedQty: new Decimal(12),
        createdAt: new Date('2026-08-28T00:00:00.000Z'),
        order: {
          orderNo: 'GD-1',
          customName: null,
          isUrgent: false,
          promisedDate: null,
          workOrderVersion: 2,
        },
        sources: [],
        reports: [],
      },
    ]);

    await expect(
      listProductionOperationsForReporter({
        id: 'packer-1',
        role: Role.WORKER,
      }),
    ).resolves.toEqual([]);
  });
});

it('待办列表只含可报工的工单，详情与师傅工单页的可见范围一致', async () => {
  const reportable = { simpleProduction: false, status: { in: ['RELEASED', 'FOILING', 'PACKING', 'SCHEDULING', 'IN_PRODUCTION'] } };
  const readable = { simpleProduction: false, status: { not: 'SUBMITTED' } };
  dbMock.productionOperation.findMany.mockResolvedValue([]);
  await listProductionOperationsForReporter({ id: 'packer-1', role: Role.WORKER });
  await getProductionOperationForReporter('hidden', { id: 'packer-1', role: Role.WORKER });
  expect(dbMock.productionOperation.findMany.mock.calls[0]![0].where.order).toEqual(reportable);
  expect(dbMock.productionOperation.findFirst.mock.calls[0]![0].where.order).toEqual(readable);
  await listProductionProgressForReporter({ id: 'packer-1', role: Role.WORKER });
  await getProductionProgressForReporter('hidden', { id: 'packer-1', role: Role.WORKER });
  expect(dbMock.productionProgressStep.findMany.mock.calls[0]![0].where.order).toEqual(reportable);
  expect(dbMock.productionProgressStep.findFirst.mock.calls[0]![0].where.order).toEqual(readable);
});

it('rejects a worker without a paid lane before reading paid operation details', async () => {
  dbMock.user.findUnique.mockResolvedValue({ id: 'glue', role: Role.WORKER, isActive: true, workerType: WorkerType.MACHINE, machineType: MachineType.GLUE });
  await expect(getProductionOperationForReporter('packing-1', { id: 'glue', role: Role.WORKER })).rejects.toThrow();
  expect(dbMock.productionOperation.findFirst).not.toHaveBeenCalled();
});

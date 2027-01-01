import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  BillStatus,
  OrderCostCategory,
  Role,
} from '../../generated/prisma/enums';

const { dbMock } = vi.hoisted(() => {
  const mock = {
    order: { findMany: vi.fn(), findUnique: vi.fn() },
    bill: {
      findUnique: vi.fn(),
      findMany: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
    },
    billItem: { findMany: vi.fn(), createMany: vi.fn(), update: vi.fn() },
    billPayment: { findUnique: vi.fn(), create: vi.fn() },
    orderCostEntry: { findUnique: vi.fn(), create: vi.fn() },
    $executeRaw: vi.fn().mockResolvedValue(undefined),
    $transaction: vi.fn(async (fn: unknown) => {
      if (typeof fn === 'function') return await (fn as (tx: unknown) => unknown)(mock);
      return fn;
    }),
  };
  return { dbMock: mock };
});
vi.mock('@/lib/db', () => ({ db: dbMock }));

import {
  listBills,
  getAdminBillDetail,
  addOrderCostEntry,
} from '../bill';

const ownerActor = { id: 'owner-1', role: Role.ADMIN };
const salesActor = { id: 'sales-1', role: Role.SALES };

beforeEach(() => {
  dbMock.order.findMany.mockReset().mockResolvedValue([]);
  dbMock.order.findUnique.mockReset().mockResolvedValue({
    id: 'order-1',
    isSfCollect: false,
  });
  dbMock.bill.findUnique.mockReset();
  dbMock.bill.findMany.mockReset().mockResolvedValue([]);
  dbMock.bill.create.mockReset();
  dbMock.bill.update.mockReset();
  dbMock.billItem.findMany.mockReset().mockResolvedValue([]);
  dbMock.billItem.createMany.mockReset().mockResolvedValue({ count: 0 });
  dbMock.billItem.update.mockReset().mockResolvedValue({ id: 'bill-item-1' });
  dbMock.billPayment.create.mockReset().mockResolvedValue({ id: 'payment-1' });
  dbMock.billPayment.findUnique.mockReset().mockResolvedValue(null);
  dbMock.orderCostEntry.findUnique.mockReset().mockResolvedValue(null);
  dbMock.orderCostEntry.create.mockReset().mockResolvedValue({ id: 'cost-1' });
  dbMock.$executeRaw.mockReset().mockResolvedValue(undefined);
  dbMock.$transaction.mockReset().mockImplementation(async (fn: unknown) => {
    if (typeof fn === 'function') return await (fn as (tx: unknown) => unknown)(dbMock);
    return fn;
  });
});

describe('addOrderCostEntry', () => {
  const baseInput = {
    idempotencyKey: '00000000-0000-4000-8000-000000000002',
    orderId: 'order-1',
    category: OrderCostCategory.MATERIAL,
    description: '纸张',
    quantity: '2.000',
    unitPrice: '12.5000',
    amount: '25.00',
  };

  it('takes request then order lock before the fresh fulfillment read', async () => {
    await expect(addOrderCostEntry(baseInput, ownerActor)).resolves.toEqual({
      id: 'cost-1',
    });

    expect(dbMock.$executeRaw).toHaveBeenCalledTimes(2);
    expect(dbMock.$executeRaw.mock.calls[0]?.[1]).toBe(
      'print-shop-erp:cost-request:00000000-0000-4000-8000-000000000002',
    );
    expect(dbMock.$executeRaw.mock.calls[1]?.[1]).toBe(
      'print-shop-erp:order-cascade:order-1',
    );
    expect(dbMock.$executeRaw.mock.invocationCallOrder[1]).toBeLessThan(
      dbMock.order.findUnique.mock.invocationCallOrder[0]!,
    );
    expect(dbMock.order.findUnique.mock.invocationCallOrder[0]).toBeLessThan(
      dbMock.orderCostEntry.create.mock.invocationCallOrder[0]!,
    );
  });

  it('fresh-reads after a contended order lock and rejects a newly marked SF collect order', async () => {
    let releaseOrderLock!: () => void;
    let signalOrderLockReached!: () => void;
    const orderLockReached = new Promise<void>((resolve) => {
      signalOrderLockReached = resolve;
    });
    const orderLockReleased = new Promise<void>((resolve) => {
      releaseOrderLock = resolve;
    });
    dbMock.$executeRaw
      .mockResolvedValueOnce(undefined)
      .mockImplementationOnce(async () => {
        signalOrderLockReached();
        await orderLockReleased;
      });
    dbMock.order.findUnique.mockResolvedValue({
      id: 'order-1',
      isSfCollect: true,
    });

    const pending = addOrderCostEntry(
      { ...baseInput, category: OrderCostCategory.SHIPPING },
      ownerActor,
    );
    await orderLockReached;
    expect(dbMock.order.findUnique).not.toHaveBeenCalled();
    releaseOrderLock();

    await expect(pending).rejects.toThrow(/顺丰到付.*不能录入物流费/);
    expect(dbMock.orderCostEntry.findUnique).toHaveBeenCalledTimes(1);
    expect(dbMock.orderCostEntry.create).not.toHaveBeenCalled();
  });

  it('replays an existing shipping write even if the order is now SF collect', async () => {
    dbMock.order.findUnique.mockResolvedValue({
      id: 'order-1',
      isSfCollect: true,
    });
    dbMock.orderCostEntry.findUnique.mockResolvedValue({
      id: 'cost-existing',
      orderId: 'order-1',
      amount: '25.00',
      category: OrderCostCategory.SHIPPING,
      description: '物流费',
      quantity: null,
      unit: null,
      unitPrice: null,
      remark: null,
      createdById: 'owner-1',
    });

    await expect(
      addOrderCostEntry(
        {
          ...baseInput,
          category: OrderCostCategory.SHIPPING,
          description: '物流费',
          quantity: null,
          unitPrice: null,
        },
        ownerActor,
      ),
    ).resolves.toMatchObject({ id: 'cost-existing' });
    expect(dbMock.orderCostEntry.create).not.toHaveBeenCalled();
  });

  it('reports a mismatched replay key before applying the current SF restriction', async () => {
    dbMock.order.findUnique.mockResolvedValue({
      id: 'order-1',
      isSfCollect: true,
    });
    dbMock.orderCostEntry.findUnique.mockResolvedValue({
      id: 'cost-existing',
      orderId: 'order-1',
      amount: '30.00',
      category: OrderCostCategory.SHIPPING,
      description: '物流费',
      quantity: null,
      unit: null,
      unitPrice: null,
      remark: null,
      createdById: 'owner-1',
    });

    await expect(
      addOrderCostEntry(
        {
          ...baseInput,
          category: OrderCostCategory.SHIPPING,
          description: '物流费',
          quantity: null,
          unitPrice: null,
        },
        ownerActor,
      ),
    ).rejects.toThrow(/请求标识已被其他记录使用/);
    expect(dbMock.orderCostEntry.create).not.toHaveBeenCalled();
  });

  it('allows non-shipping manual costs on an SF collect order', async () => {
    dbMock.order.findUnique.mockResolvedValue({
      id: 'order-1',
      isSfCollect: true,
    });

    await expect(addOrderCostEntry(baseInput, ownerActor)).resolves.toEqual({
      id: 'cost-1',
    });
  });

  it('rejects automatic cost categories and mismatched multiplication', async () => {
    await expect(
      addOrderCostEntry(
        { ...baseInput, category: OrderCostCategory.PIECEWORK },
        ownerActor,
      ),
    ).rejects.toThrow(/自动汇总/);
    await expect(
      addOrderCostEntry({ ...baseInput, amount: '24.99' }, ownerActor),
    ).rejects.toThrow(/数量 × 单价/);
  });

  it('rejects values that would be rounded or overflow database decimals', async () => {
    await expect(
      addOrderCostEntry({ ...baseInput, amount: '25.001' }, ownerActor),
    ).rejects.toThrow(/成本金额小数最多 2 位/);
    await expect(
      addOrderCostEntry(
        {
          ...baseInput,
          quantity: null,
          unitPrice: null,
          amount: '10000000000.00',
        },
        ownerActor,
      ),
    ).rejects.toThrow(/成本金额超过可保存上限/);
    await expect(
      addOrderCostEntry(
        { ...baseInput, quantity: '1.0001', unitPrice: null },
        ownerActor,
      ),
    ).rejects.toThrow(/成本数量小数最多 3 位/);
    await expect(
      addOrderCostEntry(
        { ...baseInput, quantity: '1000000000', unitPrice: null },
        ownerActor,
      ),
    ).rejects.toThrow(/成本数量超过可保存上限/);
    await expect(
      addOrderCostEntry(
        { ...baseInput, quantity: null, unitPrice: '1.00001' },
        ownerActor,
      ),
    ).rejects.toThrow(/成本单价小数最多 4 位/);
    await expect(
      addOrderCostEntry(
        { ...baseInput, quantity: null, unitPrice: '100000000' },
        ownerActor,
      ),
    ).rejects.toThrow(/成本单价超过可保存上限/);
    expect(dbMock.$transaction).not.toHaveBeenCalled();
  });

  it('allows a precise signed adjustment but never a rounded-to-zero entry', async () => {
    await expect(
      addOrderCostEntry(
        {
          ...baseInput,
          category: OrderCostCategory.ADJUSTMENT,
          quantity: null,
          unitPrice: null,
          amount: '-1.25',
        },
        ownerActor,
      ),
    ).resolves.toEqual({ id: 'cost-1' });
    await expect(
      addOrderCostEntry(
        {
          ...baseInput,
          category: OrderCostCategory.ADJUSTMENT,
          quantity: null,
          unitPrice: null,
          amount: '0.001',
        },
        ownerActor,
      ),
    ).rejects.toThrow(/小数最多 2 位/);
  });

  it('replays a stable request key without inserting twice', async () => {
    dbMock.orderCostEntry.findUnique.mockResolvedValue({
      id: 'cost-existing',
      orderId: 'order-1',
      amount: '25.00',
      category: OrderCostCategory.MATERIAL,
      description: '纸张',
      quantity: '2.000',
      unit: null,
      unitPrice: '12.5000',
      remark: null,
      createdById: 'owner-1',
    });
    const result = await addOrderCostEntry(baseInput, ownerActor);
    expect(result.id).toBe('cost-existing');
    expect(dbMock.orderCostEntry.create).not.toHaveBeenCalled();
  });

  it('rejects a cost replay when any descriptive payload field changed', async () => {
    dbMock.orderCostEntry.findUnique.mockResolvedValue({
      id: 'cost-existing',
      orderId: 'order-1',
      amount: '25.00',
      category: OrderCostCategory.MATERIAL,
      description: '纸张',
      quantity: '2.000',
      unit: '张',
      unitPrice: '12.5000',
      remark: '原始',
      createdById: 'owner-1',
    });
    const cases = [
      { ...baseInput, description: '特种纸', unit: '张', remark: '原始' },
      {
        ...baseInput,
        quantity: '1.000',
        unitPrice: '25.0000',
        unit: '张',
        remark: '原始',
      },
      { ...baseInput, unit: '公斤', remark: '原始' },
      { ...baseInput, unit: '张', remark: '修改后' },
    ];

    for (const input of cases) {
      await expect(addOrderCostEntry(input, ownerActor)).rejects.toThrow(
        /请求标识已被其他记录使用/,
      );
    }
    expect(dbMock.orderCostEntry.create).not.toHaveBeenCalled();
  });
});

describe('listBills', () => {
  it('rejects invalid period', async () => {
    await expect(listBills({ period: '2026/05' })).rejects.toThrow(
      /月份格式非法/,
    );
  });

  it('filters by salesUserId / period / status together', async () => {
    await listBills({
      salesUserId: 'sales-1',
      period: '2026-05',
      status: BillStatus.ISSUED,
    });
    const where = dbMock.bill.findMany.mock.calls[0][0].where;
    expect(where).toEqual({
      salesUserId: 'sales-1',
      period: '2026-05',
      status: BillStatus.ISSUED,
    });
    const query = dbMock.bill.findMany.mock.calls[0][0];
    expect(query.orderBy).toEqual([
      { period: 'desc' },
      { salesUserId: 'asc' },
      { sequence: 'asc' },
    ]);
    expect(query.select.sequence).toBe(true);
  });

  it('no filter returns everything', async () => {
    await listBills({});
    expect(dbMock.bill.findMany.mock.calls[0][0].where).toEqual({});
  });
});

describe('bill detail read models', () => {
  it('returns null when bill is missing', async () => {
    dbMock.bill.findUnique.mockResolvedValue(null);
    const r = await getAdminBillDetail('ghost');
    expect(r).toBeNull();
  });

  it('includes auditable cost details for original and rework orders', async () => {
    dbMock.bill.findUnique.mockResolvedValue({
      id: 'bill-1',
      items: [{ id: 'item-1', orderId: 'o1', orderAmount: '500.00', order: { orderNo: '20260501-0001' } }],
    });
    const r = await getAdminBillDetail('bill-1');
    expect(r).toBeTruthy();
    const query = dbMock.bill.findUnique.mock.calls[0][0];
    expect(query.select.sequence).toBe(true);
    const orderSelect = query.select.items.select.order.select;
    expect(orderSelect.id).toBe(true);
    expect(orderSelect.settlementType).toBe(true);
    // 归档明细“工单名称”列读 customName；停用的客户名称/简称不再读取。
    expect(orderSelect.customName).toBe(true);
    expect(orderSelect).not.toHaveProperty('customerRef');
    expect(orderSelect.costEntries.include.createdBy).toEqual({
      select: { displayName: true },
    });
    expect(orderSelect.reworkOrders.select.costEntries).toEqual({
      orderBy: { createdAt: 'asc' },
      select: {
        id: true,
        category: true,
        description: true,
        quantity: true,
        unit: true,
        unitPrice: true,
        amount: true,
        remark: true,
        createdAt: true,
        createdBy: { select: { displayName: true } },
      },
    });
    void salesActor; // reference to avoid unused import
  });
});

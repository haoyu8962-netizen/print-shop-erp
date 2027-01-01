import { it, expect, vi, beforeEach } from 'vitest';
import { Role } from '../../generated/prisma/enums';
import { UnauthorizedError } from '../../lib/auth/errors';

const { permissionsMock, billMock, revalidatePathMock, MockBillError } = vi.hoisted(() => ({
  permissionsMock: { requirePermission: vi.fn() },
  billMock: { addOrderCostEntry: vi.fn() },
  revalidatePathMock: vi.fn(),
  MockBillError: class extends Error {
    constructor(m: string) {
      super(m);
      this.name = 'BillError';
    }
  },
}));

vi.mock('@/lib/auth/permissions', () => ({
  requirePermission: permissionsMock.requirePermission,
}));
vi.mock('@/lib/bill', () => ({
  addOrderCostEntry: billMock.addOrderCostEntry,
  BillError: MockBillError,
}));
vi.mock('next/cache', () => ({ revalidatePath: revalidatePathMock }));

import { createOrderCostEntryAction } from '../bill';

const ownerActor = {
  id: 'owner-1',
  username: 'o',
  displayName: '管理员',
  role: Role.ADMIN,
  workerType: null,
  machineType: null,
};

const costForm = (data: Record<string, string> = {}): FormData => {
  const f = new FormData();
  f.set('idempotencyKey', '00000000-0000-4000-8000-000000000001');
  f.set('orderId', 'order-1');
  f.set('category', 'MATERIAL');
  f.set('description', '补录纸张');
  f.set('amount', '12.50');
  for (const [k, v] of Object.entries(data)) f.set(k, v);
  return f;
};

beforeEach(() => {
  permissionsMock.requirePermission.mockReset();
  billMock.addOrderCostEntry.mockReset();
  revalidatePathMock.mockReset();
});

it('requires bill:manage before parsing or writing an order cost entry', async () => {
  permissionsMock.requirePermission.mockRejectedValue(new UnauthorizedError('未登录'));
  await expect(createOrderCostEntryAction(null, new FormData())).rejects.toBeInstanceOf(UnauthorizedError);
  expect(permissionsMock.requirePermission).toHaveBeenCalledWith('bill:manage');
  expect(revalidatePathMock).not.toHaveBeenCalled();
});

it('rejects an invalid cost entry without writing', async () => {
  permissionsMock.requirePermission.mockResolvedValue(ownerActor);
  const result = await createOrderCostEntryAction(null, costForm({ amount: 'abc' }));
  expect(result.status).toBe('invalid');
  expect(billMock.addOrderCostEntry).not.toHaveBeenCalled();
  expect(revalidatePathMock).not.toHaveBeenCalled();
});

it('saves a cost entry and refreshes the order page', async () => {
  permissionsMock.requirePermission.mockResolvedValue(ownerActor);
  billMock.addOrderCostEntry.mockResolvedValue({ id: 'cost-1' });
  const result = await createOrderCostEntryAction(null, costForm());
  expect(result).toEqual({ status: 'success', costEntryId: 'cost-1' });
  expect(billMock.addOrderCostEntry).toHaveBeenCalledWith(
    expect.objectContaining({ orderId: 'order-1', amount: '12.50' }),
    ownerActor,
  );
  expect(revalidatePathMock).toHaveBeenCalledWith('/orders/order-1');
});

it('returns a BillError message and rethrows unknown errors', async () => {
  permissionsMock.requirePermission.mockResolvedValue(ownerActor);
  billMock.addOrderCostEntry.mockRejectedValueOnce(new MockBillError('成本金额不能为 0'));
  expect(await createOrderCostEntryAction(null, costForm())).toEqual({
    status: 'error',
    message: '成本金额不能为 0',
  });
  billMock.addOrderCostEntry.mockRejectedValueOnce(new Error('boom'));
  await expect(createOrderCostEntryAction(null, costForm())).rejects.toThrow('boom');
});

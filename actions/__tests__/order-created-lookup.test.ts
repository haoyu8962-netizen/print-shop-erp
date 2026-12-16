import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Role } from '@/generated/prisma/enums';

const { requirePermission, findOrdersBySubmissionIds } = vi.hoisted(() => ({
  requirePermission: vi.fn(), findOrdersBySubmissionIds: vi.fn(),
}));
vi.mock('server-only', () => ({}));
vi.mock('@/lib/auth/permissions', () => ({ requirePermission }));
vi.mock('@/lib/order/submission-result', () => ({ findOrdersBySubmissionIds, readOrderSubmissionResult: vi.fn() }));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('next/navigation', () => ({ redirect: vi.fn() }));

import { findCreatedOrdersAction } from '../order';

const actor = { id: 'sales-1', role: Role.SALES };
const match = { submissionId: 'submission-1', orderId: 'order-1', orderNo: 'GD-1' };

describe('按建单编号核对已建工单', () => {
  beforeEach(() => {
    requirePermission.mockReset().mockResolvedValue(actor);
    findOrdersBySubmissionIds.mockReset().mockResolvedValue([match]);
  });

  it('没有建单权限时不查询', async () => {
    requirePermission.mockRejectedValue(new Error('无权限'));
    await expect(findCreatedOrdersAction(['submission-1'])).rejects.toThrow('无权限');
    expect(findOrdersBySubmissionIds).not.toHaveBeenCalled();
  });

  it('以当前账号查询，忽略格式不对的编号，一次最多二十个', async () => {
    const ids = Array.from({ length: 30 }, (_, index) => `submission-${index}`);
    expect(await findCreatedOrdersAction([null, 'x'.repeat(65), ...ids])).toEqual([match]);
    expect(requirePermission).toHaveBeenCalledWith('order:create');
    expect(findOrdersBySubmissionIds).toHaveBeenCalledWith(ids.slice(0, 20), actor);
  });

  it.each([[undefined], ['submission-1'], [[]], [[1, {}]]])('没有可用编号时返回空结果 %#', async (input) => {
    expect(await findCreatedOrdersAction(input)).toEqual([]);
    expect(findOrdersBySubmissionIds).not.toHaveBeenCalled();
  });
});

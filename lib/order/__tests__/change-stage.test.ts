import { describe, expect, it, vi } from 'vitest';
import type { Prisma } from '@/generated/prisma/client';
import { previewOrderChangeWorkOrderImpactInTx } from '../change-stage';

function txWithHold(fromStatus: string | null) {
  const findFirst = vi.fn().mockResolvedValue(fromStatus ? { fromStatus } : null);
  return { tx: { orderWorkflowDecision: { findFirst } } as unknown as Prisma.TransactionClient, findFirst };
}

describe('previewOrderChangeWorkOrderImpactInTx', () => {
  it.each([
    ['SUBMITTED', 3, false],
    ['CONFIRMED', 4, false],
    ['RELEASED', 4, true],
    ['PACKING', 4, true],
  ] as const)('%s 按当前阶段计算版本与重印', async (status, after, reprints) => {
    const { tx, findFirst } = txWithHold(null);
    await expect(previewOrderChangeWorkOrderImpactInTx(tx, { id: 'o1', status, workOrderVersion: 3 }))
      .resolves.toEqual({ workOrderVersionAfter: after, reprintsPaper: reprints });
    expect(findFirst).not.toHaveBeenCalled();
  });

  it.each([
    ['RELEASED', 2, true],
    ['FOILING', 2, true],
    ['CONFIRMED', 2, false],
  ] as const)('暂停单按暂停前的 %s 计算', async (fromStatus, after, reprints) => {
    const { tx } = txWithHold(fromStatus);
    await expect(previewOrderChangeWorkOrderImpactInTx(tx, { id: 'o1', status: 'ON_HOLD', workOrderVersion: 1 }))
      .resolves.toEqual({ workOrderVersionAfter: after, reprintsPaper: reprints });
  });

  it('暂停记录缺失时拒绝预览，不按暂停状态猜测', async () => {
    const { tx } = txWithHold(null);
    await expect(previewOrderChangeWorkOrderImpactInTx(tx, { id: 'o1', status: 'ON_HOLD', workOrderVersion: 1 }))
      .rejects.toThrow('暂停工单缺少可验证的原生产状态');
  });
});

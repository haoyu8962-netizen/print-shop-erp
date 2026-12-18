import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Role } from '../../generated/prisma/enums';
import { UnauthorizedError } from '../../lib/auth/errors';

const {
  permissionMock,
  lockMock,
  lockDayMock,
  markPaidMock,
  revalidatePathMock,
  redirectMock,
  MockSettlementError,
  MockInterruptedError,
} = vi.hoisted(() => ({
  permissionMock: vi.fn(),
  lockMock: vi.fn(),
  lockDayMock: vi.fn(),
  markPaidMock: vi.fn(),
  revalidatePathMock: vi.fn(),
  redirectMock: vi.fn((href: string) => {
    throw new Error(`NEXT_REDIRECT:${href}`);
  }),
  MockSettlementError: class extends Error {},
  MockInterruptedError: class extends Error {
    constructor(public readonly partialResult: unknown, cause: unknown) { super('interrupted', { cause }); }
  },
}));

vi.mock('@/lib/auth/permissions', () => ({
  requirePermission: permissionMock,
}));
vi.mock('@/lib/salary/piecework-settlement', () => ({
  lockPieceworkSettlement: lockMock,
  lockPieceworkSettlementsForDate: lockDayMock,
  markPieceworkSettlementPaid: markPaidMock,
  PieceworkSettlementBatchInterruptedError: MockInterruptedError,
  PieceworkSettlementError: MockSettlementError,
}));
vi.mock('next/cache', () => ({ revalidatePath: revalidatePathMock }));
vi.mock('next/navigation', () => ({ redirect: redirectMock }));

import {
  lockPieceworkSettlementAction,
  lockPieceworkSettlementDayAction,
  markPieceworkSettlementPaidAction,
} from '../owner-piecework-settlement';

const actor = {
  id: 'admin-1',
  role: Role.ADMIN,
  username: 'owner',
  displayName: '管理员',
};

function form(values: Record<string, string>): FormData {
  const result = new FormData();
  for (const [key, value] of Object.entries(values)) result.set(key, value);
  return result;
}

beforeEach(() => {
  permissionMock.mockReset().mockResolvedValue(actor);
  lockMock.mockReset();
  lockDayMock.mockReset();
  markPaidMock.mockReset();
  revalidatePathMock.mockReset();
  redirectMock.mockReset().mockImplementation((href: string) => {
    throw new Error(`NEXT_REDIRECT:${href}`);
  });
});

describe('piecework settlement owner actions', () => {
  it('authenticates before locking a settlement', async () => {
    permissionMock.mockRejectedValue(new UnauthorizedError('未登录'));

    await expect(
      lockPieceworkSettlementAction(
        'worker-1',
        '2026-08-27',
        null,
        new FormData(),
      ),
    ).rejects.toBeInstanceOf(UnauthorizedError);
    expect(lockMock).not.toHaveBeenCalled();
  });

  it('rejects an invalid day at the action boundary', async () => {
    const result = await lockPieceworkSettlementAction(
      'worker-1',
      '2026-02-31',
      null,
      new FormData(),
    );

    expect(result.status).toBe('invalid');
    expect(lockMock).not.toHaveBeenCalled();
  });

  it('locks one reporter and redirects only to the salary ledger', async () => {
    lockMock.mockResolvedValue({ reporterName: '张师傅' });

    await expect(
      lockPieceworkSettlementAction(
        'worker-1',
        '2026-08-27',
        null,
        form({ returnTo: '/owner/salary/piecework?date=2026-08-27', previewBasis: 'basis-1', previewAmount: '100.00' }),
      ),
    ).rejects.toThrow(/NEXT_REDIRECT/);

    expect(lockMock).toHaveBeenCalledWith({
      reporterId: 'worker-1',
      workDate: '2026-08-27',
      actor,
      preview: { basis: 'basis-1', payableAmount: '100.00' },
    });
    expect(redirectMock).toHaveBeenCalledWith(
      '/owner/salary/piecework?date=2026-08-27&locked=%E5%BC%A0%E5%B8%88%E5%82%85',
    );
  });

  it('缺少确认时的金额或依据时不锁定', async () => {
    const incomplete: Record<string, string>[] = [{}, { previewBasis: 'basis-1' }, { previewAmount: '100.00' }];
    for (const values of incomplete) {
      expect((await lockPieceworkSettlementAction('worker-1', '2026-08-27', null, form(values))).status).toBe('invalid');
    }
    expect(lockMock).not.toHaveBeenCalled();
  });

  it('确认后记录有变化时返回原因，并重新读取工资列表', async () => {
    lockMock.mockRejectedValue(Object.assign(new MockSettlementError('请重新核对'), { code: 'PREVIEW_CHANGED' }));
    expect(
      await lockPieceworkSettlementAction('worker-1', '2026-08-27', null, form({ previewBasis: 'basis-1', previewAmount: '100.00' })),
    ).toEqual({ status: 'error', message: '请重新核对' });
    expect(revalidatePathMock.mock.calls.flat()).toEqual(['/owner/salary/piecework']);
    expect(redirectMock).not.toHaveBeenCalled();
  });

  it('returns every batch business error without claiming success', async () => {
    lockDayMock.mockResolvedValue({
      settled: [],
      alreadyLocked: [],
      errors: [
        { reporterId: 'worker-1', reporterName: '张师傅', message: '报工损坏' },
      ],
    });

    const result = await lockPieceworkSettlementDayAction(
      null,
      form({ workDate: '2026-08-27' }),
    );

    expect(result).toEqual({
      status: 'error',
      message: '张师傅：报工损坏',
    });
    expect(redirectMock).not.toHaveBeenCalled();
  });

  it('部分师傅锁定成功时分别返回本次锁定、此前已锁定和未锁定，并更新工资与考勤页面', async () => {
    lockDayMock.mockResolvedValue({
      settled: [{ reporterName: '李师傅' }],
      alreadyLocked: [{ reporterName: '王师傅' }],
      errors: [
        { reporterId: 'worker-1', reporterName: '张师傅', message: '存在待补录提成' },
      ],
    });

    expect(await lockPieceworkSettlementDayAction(null, form({ workDate: '2026-08-27' }))).toEqual({
      status: 'partial',
      locked: ['李师傅'],
      alreadyLocked: ['王师傅'],
      failures: ['张师傅：存在待补录提成'],
    });
    expect(redirectMock).not.toHaveBeenCalled();
    expect(revalidatePathMock.mock.calls.flat()).toEqual([
      '/owner/salary',
      '/owner/salary/piecework',
      '/worker/salary',
      '/foreman/attendance',
    ]);
  });

  describe('批量锁定中途系统出错', () => {
    const progress = { settled: [], alreadyLocked: [], errors: [], interrupted: { reporterId: 'worker-2', reporterName: '赵师傅' }, notAttemptedCount: 2, errorCodes: ['Error'] };
    const interruption = '处理赵师傅时系统出错，其后 2 人尚未处理。请核对下方列表后再次锁定';

    it('返回已锁定、未锁定和未处理的师傅，更新页面并把原因写入服务器日志', async () => {
      const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      lockDayMock.mockRejectedValue(new MockInterruptedError({ ...progress,
        settled: [{ reporterName: '李师傅' }], alreadyLocked: [{ reporterName: '王师傅' }],
        errors: [{ reporterId: 'worker-1', reporterName: '张师傅', message: '存在待补录提成' }] }, new TypeError('连接中断')));
      expect(await lockPieceworkSettlementDayAction(null, form({ workDate: '2026-08-27' }))).toEqual({
        status: 'partial', locked: ['李师傅'], alreadyLocked: ['王师傅'], failures: ['张师傅：存在待补录提成'], interruption,
      });
      expect(revalidatePathMock.mock.calls.flat()).toContain('/owner/salary/piecework');
      expect(redirectMock).not.toHaveBeenCalled();
      expect(consoleError).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ committedCount: 1, businessErrorCount: 1, notAttemptedCount: 2, name: 'TypeError' }));
      consoleError.mockRestore();
    });

    it('没有锁定任何人时只说明原因；最后一位师傅出错时不提剩余人数', async () => {
      const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      lockDayMock.mockRejectedValueOnce(new MockInterruptedError(progress, new Error('连接中断')));
      expect(await lockPieceworkSettlementDayAction(null, form({ workDate: '2026-08-27' }))).toEqual({ status: 'error', message: interruption });
      lockDayMock.mockRejectedValueOnce(new MockInterruptedError({ ...progress, notAttemptedCount: 0 }, new Error('连接中断')));
      expect(await lockPieceworkSettlementDayAction(null, form({ workDate: '2026-08-27' }))).toEqual({ status: 'error', message: '处理赵师傅时系统出错。请核对下方列表后再次锁定' });
      consoleError.mockRestore();
    });

    it('开始锁定前的未知异常继续抛出', async () => {
      const failure = new Error('读取名单失败');
      lockDayMock.mockRejectedValue(failure);
      await expect(lockPieceworkSettlementDayAction(null, form({ workDate: '2026-08-27' }))).rejects.toBe(failure);
    });
  });

  it('全部锁定成功时，回执人数不含此前已锁定的师傅', async () => {
    lockDayMock.mockResolvedValue({
      settled: [{ reporterName: '李师傅' }],
      alreadyLocked: [{ reporterName: '王师傅' }],
      errors: [],
    });

    await expect(
      lockPieceworkSettlementDayAction(null, form({ workDate: '2026-08-27' })),
    ).rejects.toThrow(/lockedCount=1$/);
  });

  it('marks a locked settlement paid and refreshes owner and self reads', async () => {
    markPaidMock.mockResolvedValue({ reporterName: '张师傅' });

    await expect(
      markPieceworkSettlementPaidAction(
        'settlement-1',
        null,
        new FormData(),
      ),
    ).rejects.toThrow(/NEXT_REDIRECT/);

    expect(markPaidMock).toHaveBeenCalledWith({
      settlementId: 'settlement-1',
      actor,
    });
    expect(revalidatePathMock).toHaveBeenCalledWith(
      '/worker/salary/settlement-1',
    );
  });
});

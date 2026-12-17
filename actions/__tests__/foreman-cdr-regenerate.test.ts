import { beforeEach, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  permission: vi.fn(),
  enqueue: vi.fn(),
  create: vi.fn(),
  saved: vi.fn(),
  mode: vi.fn(),
}));
vi.mock('@/lib/auth/permissions', () => ({ requirePermission: mocks.permission }));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('@/lib/cdr/workbench', () => ({ savedWorkbenchSelection: mocks.saved }));
vi.mock('@/lib/cdr/bundle', () => ({
  createBundle: mocks.create,
  enqueueBundle: mocks.enqueue,
  revokeBundleAccess: vi.fn(),
  CdrBundleError: class extends Error {},
}));
vi.mock('@/lib/public-base-url', () => ({ derivePublicBaseUrl: async () => 'https://erp.example.com' }));
vi.mock('@/lib/background-jobs/mode', () => ({ backgroundJobsMode: mocks.mode }));
import { createBundleAction } from '../foreman-cdr';

function form(bundleId?: string) {
  const data = new FormData();
  data.set('from', '2026-09-01');
  data.set('to', '2026-09-01');
  data.append('orderIds', 'o1');
  if (bundleId) data.set('bundleId', bundleId);
  return data;
}

beforeEach(() => {
  vi.resetAllMocks();
  mocks.permission.mockResolvedValue({ id: 'admin' });
  mocks.mode.mockReturnValue('durable');
  mocks.enqueue.mockResolvedValue({ bundleId: 'b2', jobId: 'j2', fileCount: 3 });
});

it('日期汇总页重新生成工作台的包时，沿用原清单的选择与范围', async () => {
  const selection = [{ id: 'o1', version: 'a'.repeat(64) }];
  mocks.saved.mockResolvedValue({ selection, scope: 'all' });
  await createBundleAction(null, form('b1'));
  expect(mocks.saved).toHaveBeenCalledWith('b1');
  expect(mocks.enqueue.mock.calls[0][0]).toMatchObject({ workbenchSelection: selection, workbenchScope: 'all' });
});

it('按日期生成的包没有清单，仍按日期窗口与工单列表重新生成', async () => {
  mocks.saved.mockResolvedValue(null);
  await createBundleAction(null, form('b1'));
  const input = mocks.enqueue.mock.calls[0][0];
  expect(input).toMatchObject({ from: '2026-09-01', orderIds: ['o1'] });
  expect(input).not.toHaveProperty('workbenchSelection');
});

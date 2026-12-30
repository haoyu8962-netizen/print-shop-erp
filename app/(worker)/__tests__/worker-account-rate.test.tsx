import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import { PieceworkOperationType, Role, WorkerType } from '@/generated/prisma/enums';

const mocks = vi.hoisted(() => ({ lane: vi.fn(), rate: vi.fn() }));
vi.mock('@/lib/db', () => ({ db: {} }));
vi.mock('@/lib/auth/session', () => ({
  requireSession: vi.fn().mockResolvedValue({ user: { id: 'worker-1', role: Role.WORKER, workerType: WorkerType.MACHINE, displayName: '师傅甲' } }),
}));
vi.mock('@/lib/production/operation-portal', () => ({ getReporterOperationTypeOrNull: mocks.lane }));
vi.mock('@/lib/salary/piecework-rate-selection', () => ({ resolveReporterPieceworkRate: mocks.rate }));
vi.mock('@/lib/background-jobs/clock', () => ({ databaseClockNow: vi.fn().mockResolvedValue(new Date('2026-12-30T02:00:00Z')) }));
vi.mock('@/components/business/auth/LogoutButton', () => ({ LogoutButton: () => null }));
import Page from '../worker/account/page';

const note = '按整个生产任务的件数分档，不按单次报工数量。';

it.each([PieceworkOperationType.PARTIAL, PieceworkOperationType.FULL])('%s 工价说明分档依据', async (lane) => {
  mocks.lane.mockResolvedValue(lane);
  mocks.rate.mockResolvedValue({ source: 'UNIFORM', book: { version: 3 }, rule: { amount: '0.0070', smallOrderAmount: '12.0000', setupAmount: '5.0000' } });
  const html = renderToStaticMarkup(await Page());
  expect(html).toContain('1–1000 个（含装版）');
  expect(html).toContain(note);
});

it('打包工价不分档，不显示分档说明', async () => {
  mocks.lane.mockResolvedValue(PieceworkOperationType.PACKING);
  mocks.rate.mockResolvedValue({ source: 'UNIFORM', book: { version: 3 }, rule: { amount: '0.1000', smallOrderAmount: null, setupAmount: null } });
  const html = renderToStaticMarkup(await Page());
  expect(html).toContain('计件单价');
  expect(html).not.toContain(note);
});

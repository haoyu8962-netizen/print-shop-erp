import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  targets: vi.fn(),
  lane: vi.fn(),
  crafts: vi.fn(),
}));

vi.mock('@/lib/db', () => ({ db: {} }));
vi.mock('@/lib/production/dispatch-targets', () => ({ currentDispatchTargets: mocks.targets }));
vi.mock('@/lib/production/reporter-operation-lane', () => ({ operationTypeForReporterAccount: mocks.lane }));
vi.mock('@/lib/production/progress-reporter-lane', () => ({ progressCraftIdsForReporter: mocks.crafts }));

import { loadDispatchPageOrders } from '../dispatch-page';
import { DispatchPlanValidationError } from '../dispatch-plan-error';

const workers = [
  { id: 'w-hand', displayName: '手压师傅' },
  { id: 'w-foil', displayName: '烫金师傅' },
];

function client(jobs: unknown[]) {
  return {
    user: { findMany: vi.fn().mockResolvedValue(workers) },
    orderChangeRequest: { count: vi.fn().mockResolvedValue(0) },
    productionOperation: { count: vi.fn().mockResolvedValue(0) },
    productionProgressStep: { count: vi.fn().mockResolvedValue(0) },
    productionTask: { count: vi.fn().mockResolvedValue(0) },
    productionJob: { findMany: vi.fn().mockResolvedValue(jobs) },
  } as never;
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.lane.mockImplementation((worker: { id: string }) => (worker.id === 'w-hand' ? 'HAND_PRESS' : null));
  mocks.crafts.mockImplementation(async (_c: unknown, worker: { id: string }) => (worker.id === 'w-foil' ? ['craft-foil'] : []));
  mocks.targets.mockResolvedValue({
    order: { status: 'CONFIRMED', pricingStatus: 'ADMIN_CONFIRMED', customName: '', orderNo: 'GD-1', revision: 3, workOrderVersion: 2, items: [{ id: 'style', sequence: 4 }] },
    targets: [
      { key: 'op', label: '手压', quantity: '1000', operationType: 'HAND_PRESS', craftId: null,
        snapshot: { lane: 'PARTIAL', items: [{ id: 'style', name: '福字', quantity: 1000, frontFoilColors: ['亚金'], backFoilColors: ['红金'] }] } },
      { key: 'progress', label: '烫金', quantity: '500', operationType: null, craftId: 'craft-foil' },
    ],
  });
});

describe('loadDispatchPageOrders', () => {
  it.each(['ON_HOLD', 'CANCELLED', 'SETTLED'])('shows a recovery reason before assigning %s orders', async status => {
    const current = await mocks.targets();
    mocks.targets.mockResolvedValueOnce({ ...current, order: { ...current.order, status } });
    const [row] = await loadDispatchPageOrders(['blocked'], client([]));
    expect(row.tasks).toEqual([]);
    expect(row.issues).toContain('当前状态不能安排生产，请返回工单处理。');
  });

  it.each(['SAMPLE_SHIPMENT', 'STANDARD'])('explains zero factory targets for %s and keeps the complete selection', async purpose => {
    mocks.targets.mockResolvedValueOnce({ order: { purpose, orderNo: 'NO-FACTORY', revision: 1, workOrderVersion: 1 }, targets: [] });
    const rows = await loadDispatchPageOrders(['zero', 'factory'], client([]));
    expect(rows).toHaveLength(2);
    expect(rows[0].tasks).toEqual([]);
    expect(rows[0].issues?.[0]).toContain(purpose === 'SAMPLE_SHIPMENT' ? '寄样工单无需' : '没有需要分配师傅');
    expect(rows[1].tasks).toHaveLength(2);
  });
  it('returns blocked orders with safe issues and keeps other selected orders visible', async () => {
    mocks.targets.mockRejectedValueOnce(new DispatchPlanValidationError(
      { id: 'bad', customName: null, orderNo: 'BAD-1', revision: 2, workOrderVersion: 1 },
      [{ code: 'UNKNOWN_CRAFT', message: '款式 #1 缺少可唯一映射的 canonical 工艺' }],
    ));
    const rows = await loadDispatchPageOrders(['bad', 'o1'], client([]));
    expect(rows[0]).toEqual({ id: 'bad', name: 'BAD-1', revision: 2, version: 1, tasks: [], issues: ['款式 #1：生产工艺不明确，请完善工艺资料。'] });
    expect(rows[1].tasks).toHaveLength(2);
    expect(mocks.targets).toHaveBeenCalledTimes(2);
  });

  it('does not disguise unexpected database failures as incomplete data', async () => {
    const error = new Error('database offline');
    mocks.targets.mockRejectedValueOnce(error);
    await expect(loadDispatchPageOrders(['o1'], client([]))).rejects.toBe(error);
  });

  it('offers workers by operation lane or progress craft, falling back to the order number', async () => {
    const [row] = await loadDispatchPageOrders(['o1'], client([]));
    expect(row).toMatchObject({ id: 'o1', name: 'GD-1', revision: 3, version: 2 });
    expect(row.tasks[0]).toEqual({ key: 'op', label: '手压', quantity: '1000', workerId: '', locked: false, styles: [{ id: 'style', text: '图 4 · 福字 · 计划 1000 个 · 过版 2 次' }], options: [{ id: 'w-hand', name: '手压师傅' }] });
    expect(row.tasks[1].options).toEqual([{ id: 'w-foil', name: '烫金师傅' }]);
  });

  it.each([
    ['工艺没有机型', { defaultWorkerType: null, defaultMachineType: null, inHouseMachineTypes: [] },
      { kind: 'CRAFT_MACHINE_TYPES', craftId: 'craft-foil', craftName: '纯彩印' }],
    ['工艺只登记旧的单一机型', { defaultWorkerType: 'MACHINE', defaultMachineType: 'GLUE', inHouseMachineTypes: [] },
      { kind: 'WORKER', machineNames: '黏封机' }],
    ['工艺允许多种机型', { defaultWorkerType: 'MACHINE', defaultMachineType: 'WINDMILL', inHouseMachineTypes: ['HAND_PRESS', 'WINDMILL'] },
      { kind: 'WORKER', machineNames: '开机仔或风车机' }],
  ])('没有可选师傅时区分原因：%s', async (_label, config, reason) => {
    const current = await mocks.targets();
    mocks.targets.mockResolvedValueOnce({ ...current, crafts: [{ id: 'craft-foil', name: '纯彩印', ...config }],
      targets: [{ ...current.targets[0], operationType: 'FULL' }, current.targets[1]] });
    mocks.lane.mockReturnValue(null);
    mocks.crafts.mockResolvedValue([]);
    const [row] = await loadDispatchPageOrders(['o1'], client([]));
    expect(row.tasks.map(task => task.missingWorker)).toEqual([{ kind: 'WORKER', machineNames: '风车机' }, reason]);
  });

  it('keeps an assigned worker who no longer qualifies and locks started jobs', async () => {
    const jobs = [{ sourceKey: 'op', workerId: 'w-gone', workerName: '离岗师傅', plannedQty: { toString: () => '800' }, status: 'IN_PROGRESS' }];
    const [row] = await loadDispatchPageOrders(['o1'], client(jobs));
    expect(row.tasks[0]).toMatchObject({ quantity: '800', workerId: 'w-gone', locked: true });
    expect(row.tasks[0].options).toContainEqual({ id: 'w-gone', name: '离岗师傅（原生产师傅）' });
  });
});

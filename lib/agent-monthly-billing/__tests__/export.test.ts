import { Readable, Writable } from 'node:stream';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { artifactMock, auditMock, clockMock, dbMock, enqueueMock, xlsxMock } = vi.hoisted(
  () => ({
    artifactMock: {
      agentMonthlyBillExportArtifactPath: vi.fn(
        (name: string) => join(tmpdir(), name),
      ),
      cleanupUntrackedAgentMonthlyBillExportArtifacts: vi.fn(),
      deleteAgentMonthlyBillExportArtifact: vi.fn(),
      ensureAgentMonthlyBillExportArtifactDir: vi.fn(),
      openAgentMonthlyBillExportArtifact: vi.fn(),
    },
    auditMock: vi.fn(),
    clockMock: vi.fn(),
    enqueueMock: vi.fn(),
    xlsxMock: vi.fn(),
    dbMock: {
      agentMonthlyBillExport: {
        findUnique: vi.fn(),
        findMany: vi.fn(),
        updateMany: vi.fn(),
        update: vi.fn(),
        create: vi.fn(),
        findUniqueOrThrow: vi.fn(),
      },
      agentMonthlyBill: { findMany: vi.fn() },
      agentMonthlyBillItem: { findMany: vi.fn() },
      agentMonthlyBillAdjustment: { findMany: vi.fn() },
      agentMonthlyBillReceipt: { findMany: vi.fn() },
      agentMonthlyBillExportSnapshot: {
        createMany: vi.fn(),
        findMany: vi.fn(),
      },
      backgroundJob: { updateMany: vi.fn() },
      backgroundJobAttempt: { updateMany: vi.fn() },
      $transaction: vi.fn(),
      $queryRaw: vi.fn(),
      $executeRaw: vi.fn(),
    },
  }),
);

const { createWriteStreamMock } = vi.hoisted(() => ({ createWriteStreamMock: vi.fn() }));
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  createWriteStreamMock.mockImplementation(actual.createWriteStream);
  return { ...actual, createWriteStream: createWriteStreamMock };
});

vi.mock('@/lib/db', () => ({ db: dbMock }));
vi.mock('@/lib/audit-log', () => ({ writeAuditLogInTx: auditMock }));
vi.mock('@/lib/background-jobs/repository', () => ({
  enqueueBackgroundJob: enqueueMock,
}));
vi.mock('@/lib/background-jobs/clock', () => ({
  databaseClockNow: clockMock,
}));
vi.mock('@/lib/export/xlsx', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/lib/export/xlsx')>();
  return { ...original, writeXlsxFile: xlsxMock };
});
vi.mock('@/lib/agent-monthly-billing/export-artifact', () => artifactMock);

import {
  AgentMonthlyBillExportStatus,
  AgentMonthlyBillStatus,
  BackgroundJobQueue,
  Prisma,
  Role,
} from '../../../generated/prisma/client';
import {
  AgentMonthlyBillExportActorInvalidError,
  AgentMonthlyBillExportExpiredError,
  AgentMonthlyBillExportFailedError,
  AgentMonthlyBillExportNotFoundError,
  AgentMonthlyBillExportSnapshotError,
  AgentMonthlyBillExportUnavailableError,
  InvalidAgentMonthlyBillExportRequestError,
  prepareAgentMonthlyBillExportDownload,
  processQueuedAgentMonthlyBillExport,
  readAgentMonthlyBillExportFileInfo,
  requestAgentMonthlyBillExport,
} from '../export';

const NOW = new Date('2026-09-02T03:00:00.000Z');
const REQUEST_KEY = '5ba4ce49-6a55-4c27-b876-f6b6edae13a4';
const actor = {
  id: 'admin-1',
  username: 'admin',
  displayName: '管理员',
  role: Role.ADMIN,
};

function exportRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 'export-1',
    requestKey: REQUEST_KEY,
    createdById: actor.id,
    filters: { period: '2026-08', status: AgentMonthlyBillStatus.CONFIRMED },
    snapshotAt: NOW,
    schemaVersion: 1,
    status: AgentMonthlyBillExportStatus.PENDING,
    backgroundJobId: 'job-1',
    matchedBillCount: 0,
    rowCounts: null,
    artifactName: null,
    fileName: '代理商月账单.xlsx',
    byteSize: null,
    expiresAt: new Date('2026-09-03T03:00:00.000Z'),
    downloadCount: 0,
    lastErrorCode: null,
    completedAt: null,
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

function snapshotPayload(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    bill: {
      period: '2026-08',
      agentDisplayNameSnapshot: '代理商 A',
      agentUsernameSnapshot: 'agent-a',
      status: AgentMonthlyBillStatus.CONFIRMED,
      memberSubtotal: '100.00',
      adjustmentAmount: '-5.00',
      totalAmount: '95.00',
      confirmedAt: NOW.toISOString(),
      paidAt: null,
      createdAt: NOW.toISOString(),
      orderCount: 0,
    },
    items: [],
    adjustments: [],
    receipts: [],
    ...overrides,
  };
}

function snapshotSource(
  status: AgentMonthlyBillStatus = AgentMonthlyBillStatus.DRAFT,
) {
  return {
    id: 'bill-1',
    period: '2026-08',
    agentDisplayNameSnapshot: '代理商 A',
    agentUsernameSnapshot: 'agent-a',
    status,
    memberSubtotal: new Prisma.Decimal('100'),
    adjustmentAmount: new Prisma.Decimal('0'),
    totalAmount: new Prisma.Decimal('100'),
    confirmedAt: status === AgentMonthlyBillStatus.DRAFT ? null : NOW,
    paidAt: null,
    createdAt: new Date('2026-08-31T00:00:00.000Z'),
    _count: { items: 0 },
    adjustments: [],
    receipt: null,
  };
}

function snapshotItem(overrides: Record<string, unknown> = {}) {
  return {
    orderNoSnapshot: 'GD-260815-001',
    orderStatusSnapshot: 'SETTLED',
    workOrderVersionSnapshot: 2,
    settledFeeSnapshot: '100.00',
    settledAtSnapshot: NOW.toISOString(),
    ...overrides,
  };
}

async function processStoredPayload(
  payload: Record<string, unknown>,
  pages: unknown[][] = [],
): Promise<Map<string, unknown[][]>> {
  dbMock.agentMonthlyBillExport.findUnique.mockResolvedValueOnce(
    exportRow({ createdBy: { ...actor, isActive: true } }),
  );
  dbMock.agentMonthlyBillExportSnapshot.findMany.mockResolvedValueOnce([{ id: 'snapshot-1' }]);
  dbMock.$queryRaw.mockImplementation(async (sql: TemplateStringsArray) => {
    if (sql[0].includes('FETCH FORWARD')) return (pages.shift() ?? []).map(item => ({ item }));
    return [{ id: 'snapshot-1', payload, itemCount: (payload.bill as { orderCount: number }).orderCount }];
  });
  dbMock.agentMonthlyBillExport.findUniqueOrThrow.mockResolvedValue(
    exportRow({
      status: AgentMonthlyBillExportStatus.READY,
      artifactName: 'export-1.xlsx',
      byteSize: BigInt(321),
      matchedBillCount: 1,
      rowCounts: { '月账单': 1 },
      completedAt: NOW,
    }),
  );
  dbMock.agentMonthlyBillExport.findMany.mockResolvedValue([]);
  const sheets = new Map<string, unknown[][]>();
  xlsxMock.mockImplementationOnce(async ({ sheets: input }) => {
    for (const sheet of input) {
      const rows: unknown[][] = [];
      for await (const row of sheet.rows) rows.push([...row]);
      sheets.set(sheet.name, rows);
    }
    return { byteLength: 321, sheetCount: input.length };
  });
  await processQueuedAgentMonthlyBillExport('export-1');
  return sheets;
}

beforeEach(() => {
  // Keep the worker clock aligned with the persisted export fixture. Only
  // Date is faked so stream consumption and asynchronous timers remain real.
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  vi.clearAllMocks();
  dbMock.$queryRaw.mockReset();
  dbMock.$executeRaw.mockReset();
  clockMock.mockResolvedValue(NOW);
  dbMock.$transaction.mockImplementation(async (callback) => callback(dbMock));
  dbMock.agentMonthlyBill.findMany.mockResolvedValue([]);
  dbMock.agentMonthlyBillItem.findMany.mockResolvedValue([]);
  dbMock.agentMonthlyBillExportSnapshot.createMany.mockResolvedValue({ count: 0 });
  dbMock.agentMonthlyBillExport.updateMany.mockResolvedValue({ count: 1 });
  artifactMock.cleanupUntrackedAgentMonthlyBillExportArtifacts.mockResolvedValue(0);
  artifactMock.deleteAgentMonthlyBillExportArtifact.mockResolvedValue(undefined);
  artifactMock.ensureAgentMonthlyBillExportArtifactDir.mockResolvedValue(undefined);
  xlsxMock.mockImplementation(async ({ sheets }) => {
    for (const sheet of sheets) {
      for await (const row of sheet.rows) {
        // Consume every generator so all sheets execute under the transaction.
        void row;
      }
    }
    return { byteLength: 321, sheetCount: sheets.length };
  });
});

afterEach(() => {
  vi.useRealTimers();
});

describe('requestAgentMonthlyBillExport', () => {
  it('persists a separate ledger and enqueues a HEAVY job idempotently', async () => {
    dbMock.agentMonthlyBillExport.findUnique.mockResolvedValue(null);
    dbMock.agentMonthlyBillExport.create.mockResolvedValue(
      exportRow({ backgroundJobId: null }),
    );
    enqueueMock.mockResolvedValue({ job: { id: 'job-1' } });

    const result = await requestAgentMonthlyBillExport({
      actor,
      requestKey: REQUEST_KEY,
      filter: { period: '2026-08', status: AgentMonthlyBillStatus.CONFIRMED },
      durable: true,
      now: NOW,
    });

    expect(result.id).toBe('export-1');
    expect(dbMock.agentMonthlyBillExport.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        requestKey: REQUEST_KEY,
        createdById: actor.id,
        filters: {
          period: '2026-08',
          status: AgentMonthlyBillStatus.CONFIRMED,
        },
        snapshotAt: NOW,
      }),
    });
    expect(enqueueMock).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'AGENT_MONTHLY_BILL_EXPORT',
        queue: BackgroundJobQueue.HEAVY,
        payload: { exportId: 'export-1' },
      }),
      dbMock,
    );
  });

  it('rejects malformed filters before creating a ledger row', async () => {
    await expect(
      requestAgentMonthlyBillExport({
        actor,
        requestKey: REQUEST_KEY,
        filter: { period: '2026-8' },
        durable: true,
      }),
    ).rejects.toBeInstanceOf(InvalidAgentMonthlyBillExportRequestError);
    expect(dbMock.agentMonthlyBillExport.create).not.toHaveBeenCalled();
  });

  it('整张账单跨批次读取明细，按账单归集并保留原顺序', async () => {
    dbMock.agentMonthlyBillExport.findUnique.mockResolvedValueOnce(null);
    dbMock.agentMonthlyBillExport.create.mockResolvedValue(exportRow());
    dbMock.agentMonthlyBill.findMany.mockResolvedValueOnce([
      { ...snapshotSource(), _count: { items: 1_000 } },
      { ...snapshotSource(), id: 'bill-2', _count: { items: 1 } },
    ]);
    function member(id: number, billId: string) {
      return {
        id: String(id), billId, orderNoSnapshot: `单号${id}`, settledAtSnapshot: NOW,
        orderStatusSnapshot: 'SETTLED', workOrderVersionSnapshot: 1,
        settledFeeSnapshot: new Prisma.Decimal(1), order: { customName: '当前名称' },
        settlementDetailSnapshot: { schemaVersion: 1, processingAmount: '1.00', orderName: '账单名称', charges: [] },
      };
    }
    dbMock.agentMonthlyBillItem.findMany
      .mockResolvedValueOnce(Array.from({ length: 1_000 }, (_, index) => member(index, index === 4 ? 'bill-2' : 'bill-1')))
      .mockResolvedValueOnce([member(1_000, 'bill-1')]);
    await requestAgentMonthlyBillExport({ actor, requestKey: REQUEST_KEY, filter: {}, durable: false });
    expect(dbMock.agentMonthlyBillItem.findMany).toHaveBeenLastCalledWith(expect.objectContaining({
      where: { billId: { in: ['bill-1', 'bill-2'] } }, orderBy: [{ settledAtSnapshot: 'asc' }, { id: 'asc' }],
      cursor: { id: '999' }, skip: 1, take: 1_000,
    }));
    const [first, second] = dbMock.agentMonthlyBillExportSnapshot.createMany.mock.calls[0][0].data;
    expect(first).toMatchObject({ sequence: 0, billId: 'bill-1', payload: { bill: { orderCount: 1_000 } } });
    expect(first.payload.items.at(-1)).toMatchObject({ orderNoSnapshot: '单号1000', orderNameSnapshot: '账单名称' });
    expect(second).toMatchObject({ sequence: 1, billId: 'bill-2', payload: { items: [{ orderNoSnapshot: '单号4' }] } });
  });

  it('快照缺少工单时停止写入和入队', async () => {
    dbMock.agentMonthlyBillExport.findUnique.mockResolvedValueOnce(null);
    dbMock.agentMonthlyBillExport.create.mockResolvedValue(exportRow());
    dbMock.agentMonthlyBill.findMany.mockResolvedValueOnce([{ ...snapshotSource(), _count: { items: 1 } }]);
    await expect(requestAgentMonthlyBillExport({ actor, requestKey: REQUEST_KEY, filter: {}, durable: true }))
      .rejects.toBeInstanceOf(AgentMonthlyBillExportSnapshotError);
    expect(dbMock.agentMonthlyBillExportSnapshot.createMany).not.toHaveBeenCalled();
    expect(enqueueMock).not.toHaveBeenCalled();
  });

  it('大账单分批判断历史名称是否可用，数据库核对整单条数失败时中止入队', async () => {
    dbMock.agentMonthlyBillExport.findUnique.mockResolvedValueOnce(null);
    dbMock.agentMonthlyBillExport.create.mockResolvedValueOnce(exportRow());
    dbMock.agentMonthlyBill.findMany.mockResolvedValueOnce([{ ...snapshotSource(), _count: { items: 2001 } }]);
    const rows = Array.from({ length: 2001 }, (_, i) => ({
      id: `item-${i}`, settledFeeSnapshot: new Prisma.Decimal(1),
      settlementDetailSnapshot: i === 0 ? null : {
        schemaVersion: 1, processingAmount: i === 2000 ? '0.99' : '1.00', orderName: '结算名称', charges: [],
      },
    }));
    dbMock.agentMonthlyBillItem.findMany.mockResolvedValueOnce(rows.slice(0, 1000))
      .mockResolvedValueOnce(rows.slice(1000, 2000)).mockResolvedValueOnce(rows.slice(2000));
    dbMock.$executeRaw.mockResolvedValueOnce(0);
    await expect(requestAgentMonthlyBillExport({ actor, requestKey: REQUEST_KEY, filter: {}, durable: true }))
      .rejects.toBeInstanceOf(AgentMonthlyBillExportSnapshotError);
    expect(dbMock.$executeRaw.mock.calls[0]).toContain(JSON.stringify(['item-0', 'item-2000']));
    expect(dbMock.agentMonthlyBillExportSnapshot.createMany).not.toHaveBeenCalled();
    expect(enqueueMock).not.toHaveBeenCalled();
  });

  it('does not reveal another administrator export on idempotent replay', async () => {
    dbMock.agentMonthlyBillExport.findUnique.mockResolvedValue(
      exportRow({ createdById: 'admin-2' }),
    );
    await expect(
      requestAgentMonthlyBillExport({
        actor,
        requestKey: REQUEST_KEY,
        filter: { period: '2026-08', status: AgentMonthlyBillStatus.CONFIRMED },
        durable: true,
      }),
    ).rejects.toBeInstanceOf(AgentMonthlyBillExportNotFoundError);
  });
});

describe('processQueuedAgentMonthlyBillExport', () => {
  it('rejects an export at its expiry boundary before opening an artifact', async () => {
    dbMock.agentMonthlyBillExport.findUnique.mockResolvedValue(
      exportRow({
        expiresAt: NOW,
        createdBy: { ...actor, isActive: true },
      }),
    );

    await expect(
      processQueuedAgentMonthlyBillExport('export-1'),
    ).rejects.toBeInstanceOf(AgentMonthlyBillExportExpiredError);
    expect(artifactMock.ensureAgentMonthlyBillExportArtifactDir).not.toHaveBeenCalled();
    expect(xlsxMock).not.toHaveBeenCalled();
    expect(dbMock.agentMonthlyBillExport.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: AgentMonthlyBillExportStatus.EXPIRED }),
      }),
    );
  });

  it('does not publish an export that expires while the workbook is generated', async () => {
    const expiresAt = new Date(NOW.getTime() + 1_000);
    dbMock.agentMonthlyBillExport.findUnique.mockResolvedValue(
      exportRow({ expiresAt, createdBy: { ...actor, isActive: true } }),
    );
    dbMock.agentMonthlyBillExportSnapshot.findMany.mockResolvedValue([]);
    xlsxMock.mockImplementationOnce(async () => {
      vi.setSystemTime(expiresAt);
      return { byteLength: 321, sheetCount: 1 };
    });

    await expect(
      processQueuedAgentMonthlyBillExport('export-1'),
    ).rejects.toBeInstanceOf(AgentMonthlyBillExportExpiredError);
    expect(artifactMock.deleteAgentMonthlyBillExportArtifact).toHaveBeenCalled();
    expect(dbMock.agentMonthlyBillExport.findUniqueOrThrow).not.toHaveBeenCalled();
    expect(auditMock).not.toHaveBeenCalled();
  });

  it('re-authorizes the requester before touching an artifact', async () => {
    dbMock.agentMonthlyBillExport.findUnique.mockResolvedValue(
      exportRow({
        createdBy: { ...actor, isActive: false },
      }),
    );
    await expect(
      processQueuedAgentMonthlyBillExport('export-1'),
    ).rejects.toBeInstanceOf(AgentMonthlyBillExportActorInvalidError);
    expect(artifactMock.ensureAgentMonthlyBillExportArtifactDir).not.toHaveBeenCalled();
  });

  it('uses one fixed membership manifest and one REPEATABLE READ snapshot for every sheet', async () => {
    dbMock.agentMonthlyBillExport.findUnique
      .mockResolvedValueOnce(
        exportRow({ createdBy: { ...actor, isActive: true } }),
      )
      .mockResolvedValue(null);
    dbMock.agentMonthlyBillExportSnapshot.findMany.mockResolvedValueOnce([{ id: 'snapshot-1' }]);
    dbMock.$queryRaw.mockResolvedValue([{ id: 'snapshot-1', itemCount: 0, payload: snapshotPayload() }]);
    dbMock.agentMonthlyBillExport.findUniqueOrThrow.mockResolvedValue(
      exportRow({
        status: AgentMonthlyBillExportStatus.READY,
        artifactName: 'export-1.xlsx',
        byteSize: BigInt(321),
        matchedBillCount: 1,
        rowCounts: { '月账单': 1 },
        completedAt: NOW,
      }),
    );
    dbMock.agentMonthlyBillExport.findMany.mockResolvedValue([]);

    const result = await processQueuedAgentMonthlyBillExport('export-1');

    expect(result).toMatchObject({ exportId: 'export-1', matchedBillCount: 1 });
    const snapshotTransaction = dbMock.$transaction.mock.calls[0];
    expect(snapshotTransaction?.[1]).toEqual({
      isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead,
      maxWait: 10_000,
      timeout: 10 * 60_000,
    });
    expect(dbMock.agentMonthlyBill.findMany).not.toHaveBeenCalled();
    expect(dbMock.agentMonthlyBillExportSnapshot.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { exportId: 'export-1' } }),
    );
  });

  it('发布结果丢失且复查也失败时保留本次文件，交给未登记文件清理', async () => {
    const responseLost = new Error('commit response lost');
    dbMock.agentMonthlyBillExport.findUnique
      .mockResolvedValueOnce(exportRow({ createdBy: { ...actor, isActive: true } }))
      .mockRejectedValueOnce(new Error('connection reset'));
    dbMock.agentMonthlyBillExportSnapshot.findMany.mockResolvedValue([]);
    dbMock.agentMonthlyBillExport.findUniqueOrThrow.mockResolvedValue(exportRow({ status: AgentMonthlyBillExportStatus.READY }));
    dbMock.$transaction
      .mockImplementationOnce(async (callback) => callback(dbMock))
      .mockImplementationOnce(async (callback) => {
        await callback(dbMock);
        throw responseLost;
      });

    const outcome = await processQueuedAgentMonthlyBillExport('export-1').catch((error: unknown) => error);
    expect(dbMock.agentMonthlyBillExport.findUnique).toHaveBeenCalledTimes(2);
    expect(artifactMock.deleteAgentMonthlyBillExportArtifact).not.toHaveBeenCalled();
    // 无法确认是否已发布时报告原错误，由后台重试复查。
    expect(outcome).toBe(responseLost);
  });

  it('等待下一批账单时清单写入失败（磁盘已满），导出失败并清理，进程不退出', async () => {
    dbMock.agentMonthlyBillExport.findUnique.mockResolvedValueOnce(
      exportRow({ createdBy: { ...actor, isActive: true } }),
    );
    const manifest = new Writable({
      highWaterMark: 1 << 20,
      write(_chunk, _encoding, callback) {
        callback();
      },
    });
    process.nextTick(() => manifest.emit('open'));
    createWriteStreamMock.mockReturnValueOnce(manifest);
    const diskFull = Object.assign(new Error('ENOSPC: no space left on device, write'), {
      code: 'ENOSPC',
    });
    let errorListenersWhileWaiting = -1;
    dbMock.agentMonthlyBillExportSnapshot.findMany
      .mockResolvedValueOnce(
        Array.from({ length: 500 }, (_, index) => ({ id: `snapshot-${index}` })),
      )
      .mockImplementationOnce(async () => {
        // 首批已写入缓冲、未触发等待；查询下一批期间写入失败。
        errorListenersWhileWaiting = manifest.listenerCount('error');
        manifest.destroy(diskFull);
        await new Promise((resolve) => setImmediate(resolve));
        return [];
      });

    await expect(processQueuedAgentMonthlyBillExport('export-1')).rejects.toBe(diskFull);
    expect(errorListenersWhileWaiting).toBeGreaterThan(0);
    expect(xlsxMock).not.toHaveBeenCalled();
    expect(artifactMock.deleteAgentMonthlyBillExportArtifact).toHaveBeenCalledTimes(1);
    expect(dbMock.agentMonthlyBillExport.updateMany).not.toHaveBeenCalled();
  });

  it('keeps the request-time DRAFT row when the live bill becomes CONFIRMED before execution', async () => {
    dbMock.agentMonthlyBillExport.findUnique.mockResolvedValueOnce(null);
    dbMock.agentMonthlyBill.findMany.mockResolvedValueOnce([snapshotSource()]);
    dbMock.agentMonthlyBillExport.create.mockResolvedValue(
      exportRow({ backgroundJobId: null }),
    );
    dbMock.agentMonthlyBillExportSnapshot.createMany.mockResolvedValue({ count: 1 });

    await requestAgentMonthlyBillExport({
      actor,
      requestKey: REQUEST_KEY,
      filter: { period: '2026-08', status: AgentMonthlyBillStatus.DRAFT },
      durable: false,
    });
    const persisted = dbMock.agentMonthlyBillExportSnapshot.createMany.mock
      .calls[0]?.[0].data[0].payload;
    expect(persisted).toMatchObject({
      bill: { status: AgentMonthlyBillStatus.DRAFT, totalAmount: '100.00' },
    });
    expect(clockMock).toHaveBeenCalledWith(dbMock);

    dbMock.agentMonthlyBill.findMany.mockClear();
    dbMock.agentMonthlyBill.findMany.mockResolvedValue([
      snapshotSource(AgentMonthlyBillStatus.CONFIRMED),
    ]);
    dbMock.agentMonthlyBillExport.findUnique.mockResolvedValueOnce(
      exportRow({
        filters: { period: '2026-08', status: AgentMonthlyBillStatus.DRAFT },
        createdBy: { ...actor, isActive: true },
      }),
    );
    dbMock.agentMonthlyBillExportSnapshot.findMany.mockResolvedValueOnce([{ id: 'snapshot-1' }]);
    dbMock.$queryRaw.mockResolvedValue([{ id: 'snapshot-1', itemCount: 0, payload: persisted }]);
    dbMock.agentMonthlyBillExport.findUniqueOrThrow.mockResolvedValue(
      exportRow({
        status: AgentMonthlyBillExportStatus.READY,
        artifactName: 'export-1.xlsx',
        byteSize: BigInt(321),
        matchedBillCount: 1,
        rowCounts: { '月账单': 1 },
        completedAt: NOW,
      }),
    );
    dbMock.agentMonthlyBillExport.findMany.mockResolvedValue([]);
    const billSheetRows: unknown[][] = [];
    xlsxMock.mockImplementationOnce(async ({ sheets }) => {
      for (const [sheetIndex, sheet] of sheets.entries()) {
        for await (const row of sheet.rows) {
          if (sheetIndex === 0) billSheetRows.push([...row]);
        }
      }
      return { byteLength: 321, sheetCount: sheets.length };
    });

    await processQueuedAgentMonthlyBillExport('export-1');

    expect(dbMock.agentMonthlyBill.findMany).not.toHaveBeenCalled();
    expect(billSheetRows[1]?.[3]).toBe('草稿');
    expect(billSheetRows[1]?.[7]).toMatchObject({
      kind: 'xlsx-decimal',
      value: '100.00',
    });
  });
});

describe('结算成员表：客户名称/简称停用后的工单名称列', () => {
  it('freezes the request-time order name and no longer copies the customer snapshot', async () => {
    dbMock.agentMonthlyBillExport.findUnique.mockResolvedValueOnce(null);
    dbMock.agentMonthlyBill.findMany.mockResolvedValueOnce([{ ...snapshotSource(), _count: { items: 1 } }]);
    dbMock.agentMonthlyBillItem.findMany.mockResolvedValueOnce([{
      id: 'item-1', billId: 'bill-1', orderNoSnapshot: 'GD-260815-001',
      orderStatusSnapshot: 'SETTLED', workOrderVersionSnapshot: 2,
      settledFeeSnapshot: new Prisma.Decimal('100'), settledAtSnapshot: NOW,
      order: { customName: '中秋礼盒' },
    }]);
    dbMock.agentMonthlyBillExport.create.mockResolvedValue(
      exportRow({ backgroundJobId: null }),
    );
    dbMock.agentMonthlyBillExportSnapshot.createMany.mockResolvedValue({ count: 1 });

    await requestAgentMonthlyBillExport({
      actor,
      requestKey: REQUEST_KEY,
      filter: { period: '2026-08' },
      durable: false,
    });

    const itemSelect = dbMock.agentMonthlyBillItem.findMany.mock.calls[0]?.[0].select;
    expect(itemSelect.order).toEqual({ select: { customName: true } });
    expect(itemSelect).not.toHaveProperty('customerRefSnapshot');
    const persisted = dbMock.agentMonthlyBillExportSnapshot.createMany.mock
      .calls[0]?.[0].data[0].payload;
    expect(persisted.items).toEqual([
      {
        orderNoSnapshot: 'GD-260815-001',
        orderNameSnapshot: '中秋礼盒',
        orderNameAtSettlement: false,
        orderStatusSnapshot: 'SETTLED',
        workOrderVersionSnapshot: 2,
        settledFeeSnapshot: '100.00',
        settledAtSnapshot: NOW.toISOString(),
      },
    ]);

    const sheets = await processStoredPayload(persisted);
    expect(sheets.get('工单明细')).toEqual([
      ['账期', '外部销售', '工单号', '工单名称', '工单状态', '纸单版本', '工单金额', '结算时间', '名称依据', '销售账号'],
      [
        '2026-08', '代理商 A', 'GD-260815-001', '中秋礼盒', '已结算', 2,
        { kind: 'xlsx-decimal', value: '100.00' }, '2026/09/02 11:00', '导出时名称', 'agent-a',
      ],
    ]);
  });

  it('still renders a snapshot queued before the change, leaving the order name blank instead of showing the customer', async () => {
    const sheets = await processStoredPayload(snapshotPayload({
      bill: { ...snapshotPayload().bill as Record<string, unknown>, orderCount: 1 },
      // 停用前写入的快照形状：带 customerRefSnapshot，没有 orderNameSnapshot。
      items: [snapshotItem({ customerRefSnapshot: '客户甲' })],
    }));
    const members = sheets.get('工单明细');
    expect(members?.[0]?.[3]).toBe('工单名称');
    expect(members?.[1]?.slice(2, 4)).toEqual(['GD-260815-001', null]);
    for (const rows of sheets.values()) expect(JSON.stringify(rows)).not.toContain('客户');
  });

  it('leaves the order name cell blank rather than repeating the order number', async () => {
    const sheets = await processStoredPayload(snapshotPayload({
      bill: { ...snapshotPayload().bill as Record<string, unknown>, orderCount: 2 },
      items: [
        snapshotItem({ orderNameSnapshot: '  ' }),
        snapshotItem({ orderNoSnapshot: 'GD-260815-002', orderNameSnapshot: null }),
      ],
    }));
    expect(sheets.get('工单明细')?.slice(1).map((row) => row[3])).toEqual([null, null]);
  });

  it('keeps rejecting unknown snapshot keys', async () => {
    await expect(processStoredPayload(snapshotPayload({
      bill: { ...snapshotPayload().bill as Record<string, unknown>, orderCount: 1 },
      items: [snapshotItem({ customerName: '客户甲' })],
    }))).rejects.toBeInstanceOf(AgentMonthlyBillExportSnapshotError);
    expect(artifactMock.deleteAgentMonthlyBillExportArtifact).toHaveBeenCalled();
  });

  it('按清单顺序读取不可变大账单，逐批校验末行和旧名称', async () => {
    const payload = snapshotPayload({ bill: { ...snapshotPayload().bill as object, orderCount: 2001 } });
    const body = Array.from({ length: 1000 }, () => snapshotItem());
    const sheets = await processStoredPayload(payload, [
      body, body, [snapshotItem({ orderNoSnapshot: 'GD-260815-2001', orderNameSnapshot: '原名称', orderNameAtSettlement: true })],
    ]);
    const items = sheets.get('工单明细')!;
    expect(items).toHaveLength(2002);
    expect(items.at(-1)?.slice(2, 4)).toEqual(['GD-260815-2001', '原名称']);
    expect(items.at(-1)?.[8]).toBe('出账时名称');
    expect(dbMock.$executeRaw.mock.calls[0][1]).toBe('snapshot-1');
    expect(dbMock.$executeRaw.mock.calls.at(-1)?.[0][0]).toContain('CLOSE bill_export_items');
    expect(dbMock.agentMonthlyBillItem.findMany).not.toHaveBeenCalled();
  });

  it.each(['损坏', '缺失'])('大账单末批明细%s时不发布文件', async kind => {
    const payload = snapshotPayload({ bill: { ...snapshotPayload().bill as object, orderCount: 2001 } });
    const body = Array.from({ length: 1000 }, () => snapshotItem());
    const last = kind === '损坏' ? [snapshotItem({ settledFeeSnapshot: '1.234' })] : [];
    await expect(processStoredPayload(payload, [body, body, last])).rejects.toBeInstanceOf(AgentMonthlyBillExportSnapshotError);
    expect(artifactMock.deleteAgentMonthlyBillExportArtifact).toHaveBeenCalledOnce();
    expect(dbMock.agentMonthlyBillExport.updateMany).not.toHaveBeenCalled();
  });

  it('账单快照中的工单数和明细不符时拒绝发布', async () => {
    await expect(processStoredPayload(snapshotPayload({ items: [snapshotItem()] })))
      .rejects.toBeInstanceOf(AgentMonthlyBillExportSnapshotError);
    expect(dbMock.agentMonthlyBillExport.updateMany).not.toHaveBeenCalled();
  });
});

describe('prepareAgentMonthlyBillExportDownload', () => {
  it('requires current ownership and appends an audited download count', async () => {
    const stream = Readable.from([Buffer.from('xlsx')]);
    dbMock.agentMonthlyBillExport.findUnique.mockResolvedValue(
      exportRow({
        status: AgentMonthlyBillExportStatus.READY,
        artifactName: 'export-1.xlsx',
        byteSize: BigInt(4),
        completedAt: NOW,
      }),
    );
    artifactMock.openAgentMonthlyBillExportArtifact.mockResolvedValue({
      stream,
      byteLength: 4,
    });

    await expect(
      prepareAgentMonthlyBillExportDownload('export-1', actor, NOW),
    ).resolves.toMatchObject({ stream, byteLength: 4 });
    expect(dbMock.agentMonthlyBillExport.update).toHaveBeenCalledWith({
      where: { id: 'export-1' },
      data: { downloadCount: { increment: 1 } },
    });
    expect(auditMock).toHaveBeenCalledWith(
      dbMock,
      expect.objectContaining({
        action: 'AGENT_MONTHLY_BILL_EXPORT_DOWNLOADED',
        actor,
      }),
    );
  });

  const readyExport = () => exportRow({
    status: AgentMonthlyBillExportStatus.READY, artifactName: 'export-1.xlsx', byteSize: BigInt(4), completedAt: NOW,
  });

  it.each(['EMFILE', 'ENFILE', 'EACCES', 'EIO'])('打开文件遇到 %s 时不改动记录，恢复后可再次下载', async (code) => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    dbMock.agentMonthlyBillExport.findUnique.mockResolvedValue(readyExport());
    const cause = Object.assign(new Error(code), { code });
    artifactMock.openAgentMonthlyBillExportArtifact.mockRejectedValueOnce(cause);

    const failure = await prepareAgentMonthlyBillExportDownload('export-1', actor, NOW).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(AgentMonthlyBillExportUnavailableError);
    expect(failure).toMatchObject({ cause });
    expect(log).toHaveBeenCalledWith('[agent-bill-export] artifact unavailable', { exportId: 'export-1', code });
    expect(dbMock.agentMonthlyBillExport.updateMany).not.toHaveBeenCalled();
    expect(auditMock).not.toHaveBeenCalled();
    log.mockRestore();

    artifactMock.openAgentMonthlyBillExportArtifact.mockResolvedValue({ stream: Readable.from([Buffer.from('xlsx')]), byteLength: 4 });
    await expect(prepareAgentMonthlyBillExportDownload('export-1', actor, NOW)).resolves.toMatchObject({ byteLength: 4 });
  });

  it('只读取文件信息时关闭文件，不计下载也不写下载记录', async () => {
    const stream = Readable.from([Buffer.from('xlsx')]);
    dbMock.agentMonthlyBillExport.findUnique.mockResolvedValue(readyExport());
    artifactMock.openAgentMonthlyBillExportArtifact.mockResolvedValue({ stream, byteLength: 4 });
    await expect(readAgentMonthlyBillExportFileInfo('export-1', actor, NOW)).resolves.toEqual({ byteLength: 4, fileName: '代理商月账单.xlsx' });
    expect(stream.destroyed).toBe(true);
    expect(dbMock.agentMonthlyBillExport.update).not.toHaveBeenCalled();
    expect(auditMock).not.toHaveBeenCalled();
    await expect(readAgentMonthlyBillExportFileInfo('export-1', { ...actor, id: 'admin-2' }, NOW)).rejects.toBeInstanceOf(AgentMonthlyBillExportNotFoundError);
  });

  it('文件已经丢失时把记录改为失败，不计下载', async () => {
    dbMock.agentMonthlyBillExport.findUnique.mockResolvedValue(readyExport());
    artifactMock.openAgentMonthlyBillExportArtifact.mockRejectedValue(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));
    await expect(prepareAgentMonthlyBillExportDownload('export-1', actor, NOW)).rejects.toBeInstanceOf(AgentMonthlyBillExportFailedError);
    expect(dbMock.agentMonthlyBillExport.updateMany).toHaveBeenCalledWith({
      where: { id: 'export-1', status: AgentMonthlyBillExportStatus.READY, artifactName: 'export-1.xlsx' },
      data: expect.objectContaining({ status: AgentMonthlyBillExportStatus.FAILED, lastErrorCode: 'AgentMonthlyBillExportArtifactMissingError' }),
    });
    expect(auditMock).not.toHaveBeenCalled();
  });
});


it.each(['dabiaoge-a', 'dabiaoge-b'])('exports the frozen account %s on every detail sheet even for identical names', async (username) => {
  const sheets = await processStoredPayload(snapshotPayload({
    bill: { ...snapshotPayload().bill as Record<string, unknown>, orderCount: 1, agentDisplayNameSnapshot: '大表哥', agentUsernameSnapshot: username },
    items: [snapshotItem()],
    adjustments: [{ targetPeriod: '2026-08', targetAgentDisplayNameSnapshot: '大表哥', sourcePeriod: '2026-07', sourceOrderNoSnapshot: 'OLD-001', amount: '-5.00', reason: '质量调整', createdByDisplayName: '管理员', createdAt: NOW.toISOString() }],
    receipts: [{ period: '2026-08', agentDisplayNameSnapshot: '大表哥', amount: '95.00', receivedAt: NOW.toISOString(), paymentMethod: '转账', referenceNo: null, recordedByDisplayName: '管理员' }],
  }));
  for (const name of ['工单明细', '跨月调整', '收款回执']) {
    expect(sheets.get(name)?.[0]?.at(-1)).toBe('销售账号');
    expect(sheets.get(name)?.[1]?.at(-1)).toBe(username);
  }
  expect(dbMock.agentMonthlyBill.findMany).not.toHaveBeenCalled();
});

import { describe, expect, it, vi } from 'vitest';
import { MachineType } from '../../generated/prisma/enums';

vi.mock('@/lib/db', () => ({ db: {} }));

import { buildPieceworkWorkbook } from '../../lib/salary/piecework-xlsx';
import {
  judgeSalaryExport,
  pdfQueueEvidence,
  pdfQueueEvidenceSatisfied,
  readSalaryWorkbookStats,
  summarizePdfQueueEvidence,
} from '../load-test-judge.mjs';

type Salaries = Parameters<typeof buildPieceworkWorkbook>[0];

function salaries(workers: number, days: number): Salaries {
  const rows = [];
  for (let day = 0; day < days; day += 1) {
    for (let worker = 0; worker < workers; worker += 1) {
      rows.push({
        id: `s-${day}-${worker}`,
        workerId: `w-${worker}`,
        date: new Date(Date.UTC(2026, 0, 1 + day)),
        machineType: MachineType.HAND_PRESS,
        baseSalary: '100.00',
        totalPieceworkAmount: '10.00',
        adjustmentAmount: '0.00',
        actualSalary: '110.00',
        taskCount: 1,
        orderCount: 1,
        isPaid: false,
        paidAt: null,
        worker: { displayName: `师傅${worker}`, username: `worker-${worker}` },
        items: [],
        adjustments: [],
      });
    }
  }
  return rows as unknown as Salaries;
}

const target = { formal: true, minRows: 9000, minWorkers: 50 };

describe('工资导出验收', () => {
  it('只含表头的工作簿读出零行零人，正式判定不通过', async () => {
    const stats = readSalaryWorkbookStats(await buildPieceworkWorkbook([]));
    expect(stats).toMatchObject({ summaryRows: 0, workers: 0 });
    expect(judgeSalaryExport({ ...target, stats })).toContain('below target');
  });

  it('单个师傅的 180 天不满足 50 人', async () => {
    const stats = readSalaryWorkbookStats(await buildPieceworkWorkbook(salaries(1, 180)));
    expect(stats).toMatchObject({ summaryRows: 180, workers: 1 });
    expect(judgeSalaryExport({ ...target, stats })).toContain('below target');
  });

  it('50 人 180 天共 9000 行通过', async () => {
    const stats = readSalaryWorkbookStats(await buildPieceworkWorkbook(salaries(50, 180)));
    expect(stats).toMatchObject({ summaryRows: 9000, workers: 50 });
    expect(judgeSalaryExport({ ...target, stats })).toBeNull();
  });

  it('49 人不满足人数目标，即使行数足够', async () => {
    const stats = readSalaryWorkbookStats(await buildPieceworkWorkbook(salaries(49, 184)));
    expect(stats.summaryRows).toBeGreaterThanOrEqual(9000);
    expect(judgeSalaryExport({ ...target, stats })).toContain('below target');
  });

  it('正式请求指定单个师傅直接拒绝', async () => {
    const stats = readSalaryWorkbookStats(await buildPieceworkWorkbook(salaries(50, 180)));
    expect(judgeSalaryExport({ ...target, workerId: 'w-1', stats })).toContain('all workers');
  });

  it('试跑模式只要求能读出工作簿', () => {
    expect(judgeSalaryExport({ formal: false, stats: { summaryRows: 0, workers: 0 } })).toBeNull();
    expect(judgeSalaryExport({ formal: false, stats: null })).toContain('unreadable');
  });

  it('不是 zip 的内容读取失败', () => {
    expect(() => readSalaryWorkbookStats(Buffer.from('not a zip'))).toThrow();
  });
});

describe('PDF 队列证据', () => {
  const direct = { status: 200, error: null, ...pdfQueueEvidence({}) };
  const queued = (id: string) => ({
    status: 200,
    error: null,
    ...pdfQueueEvidence({ 'x-pdf-render-mode': 'queued', 'x-pdf-job-id': id }),
  });

  it('1000 份全部直接生成时没有队列证据，正式判定不通过', () => {
    const evidence = summarizePdfQueueEvidence(Array.from({ length: 1000 }, () => direct));
    expect(evidence).toEqual({ queuedCompleted: 0, uniqueJobIds: 0, directCompleted: 1000 });
    expect(
      pdfQueueEvidenceSatisfied({ evidence, completed: 1000, healthOrderModes: { queued: 3 } }),
    ).toBe(false);
  });

  it('混入一份直接生成就不通过', () => {
    const samples = [queued('a'), queued('b'), direct];
    expect(
      pdfQueueEvidenceSatisfied({
        evidence: summarizePdfQueueEvidence(samples),
        completed: 3,
        healthOrderModes: { queued: 2 },
      }),
    ).toBe(false);
  });

  it('任务编号重复不通过', () => {
    const samples = [queued('a'), queued('a')];
    expect(
      pdfQueueEvidenceSatisfied({
        evidence: summarizePdfQueueEvidence(samples),
        completed: 2,
        healthOrderModes: { queued: 2 },
      }),
    ).toBe(false);
  });

  it('目标服务声明为直接生成或采样缺失时不通过', () => {
    const evidence = summarizePdfQueueEvidence([queued('a'), queued('b')]);
    for (const healthOrderModes of [{ direct: 2 }, { queued: 1, direct: 1 }, { '(missing)': 2 }, {}]) {
      expect(pdfQueueEvidenceSatisfied({ evidence, completed: 2, healthOrderModes })).toBe(false);
    }
  });

  it('全部排队、任务编号互不相同且服务为排队模式时通过', () => {
    const samples = Array.from({ length: 1000 }, (_, index) => queued(`job-${index}`));
    expect(
      pdfQueueEvidenceSatisfied({
        evidence: summarizePdfQueueEvidence(samples),
        completed: 1000,
        healthOrderModes: { queued: 40 },
      }),
    ).toBe(true);
  });

  it('响应头声明排队但缺任务编号时不算证据', () => {
    expect(pdfQueueEvidence({ 'x-pdf-render-mode': 'queued' }).jobId).toBeNull();
  });
});

import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AgentMonthlyBillExportStatus, Role } from '@/generated/prisma/enums';
import { db } from '@/lib/db';
import {
  deleteAgentMonthlyBillExportArtifact,
} from '../export-artifact';
import {
  processAgentMonthlyBillExportInline,
  requestAgentMonthlyBillExport,
  type AgentMonthlyBillExportFilter,
} from '../export';

vi.mock('server-only', () => ({}));

// 写入真实数据，只在一次性库（库名含 e2e / test / ci 分段）上运行。
const url = process.env.DATABASE_URL;
const disposable = Boolean(url && /(?:^|_)(?:e2e|test|ci)(?:_|$)/.test(new URL(url).pathname.slice(1)));
const postgres = disposable ? describe : describe.skip;

const prefix = `bill_export_replay_${randomUUID().replaceAll('-', '')}`;
const adminId = `${prefix}_admin`;
const agentId = `${prefix}_sales`;
const PERIOD = '2019-07';
const actor = { id: adminId, role: Role.ADMIN, username: adminId, displayName: '导出重试测试管理员' };
const createdExportIds: string[] = [];

async function requestAndRecord(requestKey: string, filter: AgentMonthlyBillExportFilter) {
  const summary = await requestAgentMonthlyBillExport({ actor, requestKey, filter, durable: false });
  if (!createdExportIds.includes(summary.id)) createdExportIds.push(summary.id);
  return summary;
}

postgres.sequential('月账单导出 · 同一请求在生成完成后重试', () => {
  beforeAll(async () => {
    await db.user.createMany({ data: [
      { id: adminId, username: adminId, displayName: '导出重试测试管理员', password: 'not-a-login-hash', role: Role.ADMIN },
      { id: agentId, username: agentId, displayName: '导出重试测试销售', password: 'not-a-login-hash', role: Role.SALES },
    ] });
    await db.agentMonthlyBill.create({ data: {
      id: `${prefix}_bill`, agentUserId: agentId, period: PERIOD,
      agentUsernameSnapshot: agentId, agentDisplayNameSnapshot: '导出重试测试销售',
      memberSubtotal: '10.00', totalAmount: '10.00',
    } });
  });

  afterAll(async () => {
    const rows = await db.agentMonthlyBillExport.findMany({ where: { id: { in: createdExportIds } } });
    for (const row of rows) {
      if (row.artifactName) await deleteAgentMonthlyBillExportArtifact(row.artifactName);
    }
    // 导出明细只许追加，导出记录又限制删除发起人，所以只清理生成的文件；
    // 测试账号与账单都带本次唯一前缀，不影响其他用例。
  });

  it('按账期和销售导出生成后，原请求带同样条件重试取回同一份导出', async () => {
    const requestKey = randomUUID();
    const filter = { period: PERIOD, agentUserId: agentId };
    const first = await requestAndRecord(requestKey, filter);
    expect(first.status).toBe(AgentMonthlyBillExportStatus.PENDING);
    // 生成前重试：仍是同一条记录。
    await expect(requestAndRecord(requestKey, { ...filter })).resolves.toMatchObject({ id: first.id });

    await processAgentMonthlyBillExportInline(first.id);
    const ready = await db.agentMonthlyBillExport.findUniqueOrThrow({ where: { id: first.id } });
    expect(ready.status).toBe(AgentMonthlyBillExportStatus.READY);
    expect(ready.matchedBillCount).toBe(1);
    // 终态不保留筛选原值。
    expect(ready.filters).toEqual({});
    expect(JSON.stringify({ ...ready, byteSize: String(ready.byteSize) })).not.toContain(agentId);

    const replay = await requestAndRecord(requestKey, { agentUserId: agentId, period: PERIOD });
    expect(replay).toMatchObject({ id: first.id, status: AgentMonthlyBillExportStatus.READY });
    expect(await db.agentMonthlyBillExport.count({ where: { requestKey } })).toBe(1);
  });

  it('生成后用同一请求标识换了筛选条件仍然拒绝', async () => {
    const requestKey = randomUUID();
    const first = await requestAndRecord(requestKey, { period: PERIOD, agentUserId: agentId });
    await processAgentMonthlyBillExportInline(first.id);
    await expect(requestAndRecord(requestKey, { period: '2019-08', agentUserId: agentId }))
      .rejects.toThrow('同一请求标识不能更换筛选条件');
    await expect(requestAndRecord(requestKey, { period: PERIOD }))
      .rejects.toThrow('同一请求标识不能更换筛选条件');
    await expect(requestAndRecord(requestKey, {}))
      .rejects.toThrow('同一请求标识不能更换筛选条件');
  });

  it('生成失败后原请求重试拿到失败记录，不误报更换条件', async () => {
    const requestKey = randomUUID();
    const filter = { period: PERIOD, agentUserId: agentId };
    const first = await requestAndRecord(requestKey, filter);
    await db.agentMonthlyBillExport.update({ where: { id: first.id }, data: { schemaVersion: 99 } });
    await expect(processAgentMonthlyBillExportInline(first.id)).rejects.toThrow();
    const failed = await db.agentMonthlyBillExport.findUniqueOrThrow({ where: { id: first.id } });
    expect(failed.status).toBe(AgentMonthlyBillExportStatus.FAILED);
    expect(failed.filters).toEqual({});
    await expect(requestAndRecord(requestKey, filter))
      .resolves.toMatchObject({ id: first.id, status: AgentMonthlyBillExportStatus.FAILED });
  });

  it('同样条件的两次导出摘要不同，摘要不含筛选原值', async () => {
    const filter = { period: PERIOD, agentUserId: agentId };
    const a = await requestAndRecord(randomUUID(), filter);
    const b = await requestAndRecord(randomUUID(), filter);
    const rows = await db.agentMonthlyBillExport.findMany({ where: { id: { in: [a.id, b.id] } } });
    const digests = rows.map((row) => row.filterDigest);
    expect(digests.every((digest) => typeof digest === 'string' && /^[0-9a-f]{64}$/.test(digest))).toBe(true);
    expect(new Set(digests).size).toBe(2);
    expect(digests.join('')).not.toContain(PERIOD);
  });

  it('升级前创建、没有摘要的生成中记录仍按保留的筛选值核对', async () => {
    const requestKey = randomUUID();
    const filter = { period: PERIOD, agentUserId: agentId };
    const first = await requestAndRecord(requestKey, filter);
    await db.agentMonthlyBillExport.update({ where: { id: first.id }, data: { filterDigest: null } });
    await expect(requestAndRecord(requestKey, filter)).resolves.toMatchObject({ id: first.id });
    await expect(requestAndRecord(requestKey, { period: PERIOD }))
      .rejects.toThrow('同一请求标识不能更换筛选条件');
  });

  it('未指定筛选时生成前后都能取回同一份导出', async () => {
    const requestKey = randomUUID();
    const first = await requestAndRecord(requestKey, {});
    await expect(requestAndRecord(requestKey, {})).resolves.toMatchObject({ id: first.id });
    await processAgentMonthlyBillExportInline(first.id);
    await expect(requestAndRecord(requestKey, {}))
      .resolves.toMatchObject({ id: first.id, status: AgentMonthlyBillExportStatus.READY });
    await expect(requestAndRecord(requestKey, { period: PERIOD }))
      .rejects.toThrow('同一请求标识不能更换筛选条件');
  });
});

import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { isDisposableE2eDatabaseName, postgresDatabaseIdentity } from '@/scripts/lib/e2e-environment';
vi.mock('server-only', () => ({}));
import { db } from '@/lib/db';
import { createBundleAccessToken, hashBundleAccessToken } from '@/lib/cdr/access-token';
import { BundleNotReadyError, getDownloadableBundle, processQueuedBundle } from '@/lib/cdr/bundle';
import { retryDeadBackgroundJob } from '../repository';

const scope = `cdr-retry-${randomUUID()}`;
const identity = process.env.DATABASE_URL ? postgresDatabaseIdentity(process.env.DATABASE_URL) : null;

describe.skipIf(!identity || !isDisposableE2eDatabaseName(identity.databaseName)).sequential('CDR 任务人工重试 · PostgreSQL', () => {
  beforeAll(async () => {
    await db.user.create({ data: { id: scope, username: scope, displayName: '测试管理员', password: 'unused', role: 'ADMIN' } });
  });
  afterAll(async () => {
    await db.designBundle.deleteMany({ where: { createdById: scope } });
    await db.backgroundJob.deleteMany({ where: { dedupeKey: { startsWith: scope } } });
    await db.user.delete({ where: { id: scope } });
  });

  /** 最后一次执行中断后的任务，以及当时已经写入的下载包状态。 */
  async function deadJobWithBundle(bundle: { status: 'READY' | 'FAILED'; lastErrorCode: string | null }) {
    const token = createBundleAccessToken();
    const job = await db.backgroundJob.create({ data: {
      queue: 'HEAVY', type: 'CDR_BUNDLE', payload: {}, dedupeKey: `${scope}-${randomUUID()}`,
      status: 'DEAD', attempts: 3, maxAttempts: 3, finishedAt: new Date(), lastErrorCode: 'WorkerLeaseExpired',
    } });
    const row = await db.designBundle.create({ data: {
      ...bundle, createdById: scope, backgroundJobId: job.id, orderIds: ['removed-order'], designIds: ['removed-design'],
      dateRangeFrom: new Date(), dateRangeTo: new Date(), downloadUrl: '',
      zipFileUrl: bundle.status === 'READY' ? 'https://example.com/bundles/ready.zip' : '',
      accessTokenHash: hashBundleAccessToken(token), expiresAt: new Date(Date.now() + 3_600_000),
    } });
    return { jobId: job.id, bundleId: row.id, token };
  }
  const bundleState = (id: string) => db.designBundle.findUniqueOrThrow({
    where: { id }, select: { status: true, lastErrorCode: true, zipFileUrl: true },
  });

  it('已就绪的下载包保持可下载，源文件已移除时处理器也直接沿用', async () => {
    const { jobId, bundleId, token } = await deadJobWithBundle({ status: 'READY', lastErrorCode: null });
    const before = await bundleState(bundleId);
    await expect(retryDeadBackgroundJob(jobId)).resolves.toBe(true);
    expect(await db.backgroundJob.findUniqueOrThrow({ where: { id: jobId } })).toMatchObject({ status: 'PENDING', maxAttempts: 6 });
    expect(await bundleState(bundleId)).toEqual(before);
    await expect(getDownloadableBundle(token)).resolves.toMatchObject({ id: bundleId });
    await expect(processQueuedBundle(bundleId)).resolves.toMatchObject({ bundleId, fileCount: 1 });
    expect(await bundleState(bundleId)).toEqual(before);
  });

  it('失败的下载包恢复为等待中，重复重试不再改动', async () => {
    const { jobId, bundleId, token } = await deadJobWithBundle({ status: 'FAILED', lastErrorCode: 'WorkerLeaseExpired' });
    expect(await Promise.all([retryDeadBackgroundJob(jobId), retryDeadBackgroundJob(jobId)])).toEqual(expect.arrayContaining([true, false]));
    expect(await bundleState(bundleId)).toEqual({ status: 'PENDING', lastErrorCode: null, zipFileUrl: '' });
    await expect(getDownloadableBundle(token)).rejects.toBeInstanceOf(BundleNotReadyError);
  });
});

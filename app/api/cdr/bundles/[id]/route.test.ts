import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  consumeRateLimit: vi.fn(),
  getDownloadableBundle: vi.fn(),
  recordBundleDownload: vi.fn(),
  signBundleDownloadUrl: vi.fn(),
}));

vi.mock('@/lib/cdr/download-rate-limit', () => ({
  consumeCdrDownloadRateLimit: mocks.consumeRateLimit,
}));
vi.mock('@/lib/cdr/bundle', async () => {
  class BundleNotFoundError extends Error {}
  class BundleExpiredError extends Error {}
  class BundleNotReadyError extends Error {
    status = 'PENDING';
  }
  return {
    BundleNotFoundError,
    BundleExpiredError,
    BundleNotReadyError,
    getDownloadableBundle: mocks.getDownloadableBundle,
    recordBundleDownload: mocks.recordBundleDownload,
  };
});
vi.mock('@/lib/cdr/download-url', () => ({
  signBundleDownloadUrl: mocks.signBundleDownloadUrl,
}));

import { BundleExpiredError, BundleNotFoundError } from '@/lib/cdr/bundle';
import { GET, HEAD } from './route';

const token = 'A'.repeat(43);
const params = Promise.resolve({ id: token });
const request = () => new Request('https://erp.example/api/cdr/bundles/token');
const bundle = {
  id: 'bundle-1', zipFileUrl: 'https://stored-long-url', zipObjectKey: 'bundles/bundle-1.zip',
  expiresAt: new Date(Date.now() + 86_400_000), downloadCount: 1,
};

beforeEach(() => {
  mocks.consumeRateLimit.mockReset().mockResolvedValue(true);
  mocks.getDownloadableBundle.mockReset().mockResolvedValue(bundle);
  mocks.recordBundleDownload.mockReset().mockResolvedValue(undefined);
  mocks.signBundleDownloadUrl.mockReset().mockReturnValue('https://oss.example/bundle.zip?sig=short');
});

describe('GET /api/cdr/bundles/[token]', () => {
  it('rejects a rate-limited requester before reading the bundle', async () => {
    mocks.consumeRateLimit.mockResolvedValue(false);
    const response = await GET(request(), { params });
    expect(response.status).toBe(429);
    expect(mocks.getDownloadableBundle).not.toHaveBeenCalled();
  });

  it('returns a short signed OSS redirect after token validation', async () => {
    const response = await GET(request(), { params });
    expect(response.status).toBe(302);
    expect(response.headers.get('location')).toBe('https://oss.example/bundle.zip?sig=short');
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(mocks.recordBundleDownload).toHaveBeenCalledExactlyOnceWith('bundle-1');
  });

  it('does not expose mock storage or distinguish missing/expired links', async () => {
    mocks.getDownloadableBundle.mockRejectedValue(new Error('missing'));
    const response = await GET(request(), { params });
    expect(response.status).toBe(503);
    mocks.getDownloadableBundle.mockRejectedValue(new BundleNotFoundError());
    const missing = await GET(request(), { params });
    expect(missing.status).toBe(404);
  });

  it.each([
    ['存储未就绪', new Error('CDR storage unavailable'), 503],
    ['签发时有效期不足一秒', new BundleExpiredError(new Date()), 404],
  ])('%s，没有下载地址时不计下载次数', async (_name, failure, status) => {
    mocks.signBundleDownloadUrl.mockImplementation(() => { throw failure; });
    const response = await GET(request(), { params });
    expect(response.status).toBe(status);
    expect(response.headers.get('location')).toBeNull();
    expect(mocks.recordBundleDownload).not.toHaveBeenCalled();
  });

  it('HEAD 给出按 HEAD 签发的地址，不计下载次数，限流与失效核对相同', async () => {
    const response = await HEAD(request(), { params });
    expect(response.status).toBe(302);
    expect(response.headers.get('location')).toBe('https://oss.example/bundle.zip?sig=short');
    expect(mocks.signBundleDownloadUrl).toHaveBeenCalledExactlyOnceWith(bundle, 'HEAD');
    expect(mocks.recordBundleDownload).not.toHaveBeenCalled();

    mocks.getDownloadableBundle.mockRejectedValue(new BundleNotFoundError());
    expect((await HEAD(request(), { params })).status).toBe(404);
    mocks.consumeRateLimit.mockResolvedValue(false);
    expect((await HEAD(request(), { params })).status).toBe(429);
  });

  it('下载包没有实际上传时不计下载次数', async () => {
    mocks.getDownloadableBundle.mockResolvedValue({ ...bundle, zipFileUrl: 'mock://bundle/1.zip' });
    expect((await GET(request(), { params })).status).toBe(503);
    expect(mocks.recordBundleDownload).not.toHaveBeenCalled();
  });
});

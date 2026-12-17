import { createHmac } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/db', () => ({ db: {} }));

import { BundleExpiredError } from '../bundle';
import { signBundleDownloadUrl } from '../download-url';

const env = {
  NODE_ENV: 'test', OSS_ACCESS_KEY_ID: 'test-id', OSS_ACCESS_KEY_SECRET: 'test-secret',
  OSS_STS_ROLE_ARN: 'acs:ram::test:role/test', OSS_BUCKET: 'cdr-test', OSS_REGION: 'oss-cn-shenzhen',
} as NodeJS.ProcessEnv;
const now = new Date();
const bundle = (remainingMs: number) => ({
  id: 'b1', zipFileUrl: 'https://files.example.test/b1.zip', zipObjectKey: 'bundles/b1.zip',
  expiresAt: new Date(now.getTime() + remainingMs),
});

describe('signBundleDownloadUrl', () => {
  it('剩余不足一秒时按链接过期处理，满一秒仍可签发', () => {
    expect(() => signBundleDownloadUrl(bundle(999), 'GET', env, now)).toThrow(BundleExpiredError);
    const url = new URL(signBundleDownloadUrl(bundle(1_000), 'GET', env, now));
    expect(url.pathname).toBe('/bundles/b1.zip');
    expect(url.searchParams.get('Signature')).toBeTruthy();
  });

  it('存储没有配置时不当作链接过期', () => {
    expect(() => signBundleDownloadUrl(bundle(60_000), 'GET', { NODE_ENV: 'test' }, now)).toThrow('CDR storage unavailable');
  });

  it.each(['GET', 'HEAD'] as const)('%s 地址的签名只对同一请求方法有效', (method) => {
    const { searchParams } = new URL(signBundleDownloadUrl(bundle(60_000), method, env, now));
    const signed = (verb: string) => createHmac('sha1', 'test-secret')
      .update(`${verb}\n\n\n${searchParams.get('Expires')}\n/cdr-test/bundles/b1.zip`).digest('base64');
    expect(searchParams.get('Signature')).toBe(signed(method));
    expect(searchParams.get('Signature')).not.toBe(signed(method === 'GET' ? 'HEAD' : 'GET'));
  });
});

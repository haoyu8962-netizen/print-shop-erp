import { readOssConfig } from '../oss/config';
import { createOssClient } from '../oss/client';
import { BundleExpiredError } from './bundle';

/**
 * Never redirect to stored arbitrary URLs or reuse a long-lived signature.
 * 存储按请求方法核对签名，只查询文件信息时须用 HEAD 签发。
 */
export function signBundleDownloadUrl(
  bundle: { id: string; zipFileUrl: string; zipObjectKey: string | null; expiresAt: Date },
  method: 'GET' | 'HEAD' = 'GET',
  env: NodeJS.ProcessEnv = process.env,
  now = new Date(),
): string {
  const objectKey = bundle.zipObjectKey;
  if (!objectKey || !/^bundles\/[A-Za-z0-9_-]+\.zip$/.test(objectKey) || objectKey !== `bundles/${bundle.id}.zip`) {
    throw new Error('Invalid CDR bundle object key');
  }
  const expires = Math.min(60, Math.floor((bundle.expiresAt.getTime() - now.getTime()) / 1_000));
  // 签名按整秒计算，剩余不足一秒时按已过期处理。
  if (expires <= 0) throw new BundleExpiredError(bundle.expiresAt);
  const cfg = readOssConfig(env);
  if (!cfg.configured) throw new Error('CDR storage unavailable');
  // ali-oss 的类型声明没有列出 HEAD，实际按传入的方法名签名。
  return createOssClient(cfg.cfg).signatureUrl(objectKey, { method: method as 'GET', expires });
}

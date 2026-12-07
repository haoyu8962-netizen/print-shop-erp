import { createHash } from 'node:crypto';
import { createServer, type IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';
import { buffer } from 'node:stream/consumers';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { recordOrderItemDesign } from '@/lib/order-design';
import { uploadBundleZip } from '@/lib/cdr/zip';
import { signDesignReadUrl } from '../read-url';

const database = vi.hoisted(() => {
  const item = { id: 'item', order: { id: 'order', status: 'DRAFT', submitterId: 'sales' } };
  const tx = {
    $executeRaw: vi.fn(),
    orderItem: { findFirst: vi.fn(async () => item) },
    orderItemDesign: { create: vi.fn(async ({ data }) => ({ ...data, id: 'design', uploadedAt: new Date() })) },
    orderLog: { create: vi.fn() },
  };
  return { tx, db: { orderItem: tx.orderItem, $transaction: vi.fn(async (work) => work(tx)) } };
});
vi.mock('@/lib/db', () => ({ db: database.db }));

const bucket = 'test-design';
const input = {
  orderId: 'order', orderItemId: 'item', fileType: 'CDR' as const, fileName: 'proof.cdr',
  objectKey: 'upload-tmp/order/item/cdr-cdf0e67a-172a-49c4-9ad4-b66a96e9d18f.cdr',
};
const actor = { id: 'sales', role: 'SALES' as const };
const contents = new Map<string, Buffer>();
const servedFiles: Array<{ key: string; bytes: Buffer }> = [];
const etag = (bytes: Buffer) => `"${createHash('md5').update(bytes).digest('hex').toUpperCase()}"`;
let changeBeforeCopy = false;
let copyHeaders: IncomingHttpHeaders;
let env: NodeJS.ProcessEnv;

// 仅用本机 HTTP 提供对象读写。ali-oss 的请求头、XML 解析、错误和压缩包传输都走正式实现。
const server = createServer(async (request, response) => {
  const key = decodeURIComponent(new URL(request.url!, 'http://localhost').pathname.slice(1));
  const source = request.headers['x-oss-copy-source'];
  if (request.method === 'PUT' && typeof source === 'string') {
    copyHeaders = request.headers;
    const sourceKey = decodeURIComponent(source).slice(`/${bucket}/`.length);
    if (changeBeforeCopy) contents.set(sourceKey, Buffer.from('newer contents'));
    const bytes = contents.get(sourceKey);
    if (!bytes || request.headers['if-match'] || request.headers['x-oss-copy-source-if-match'] !== etag(bytes)) {
      response.writeHead(412, { 'content-type': 'application/xml' });
      response.end('<Error><Code>PreconditionFailed</Code><Message>Version changed</Message><RequestId>test</RequestId></Error>');
      return;
    }
    contents.set(key, Buffer.from(bytes));
    response.writeHead(200, { 'content-type': 'application/xml' });
    response.end(`<CopyObjectResult><ETag>${etag(bytes)}</ETag><LastModified>2026-08-01T00:00:00Z</LastModified></CopyObjectResult>`);
    return;
  }
  if (request.method === 'PUT') {
    const bytes = await buffer(request);
    contents.set(key, bytes);
    response.writeHead(200, { etag: etag(bytes) }).end();
    return;
  }
  const bytes = contents.get(key);
  if (!bytes) { response.writeHead(404).end(); return; }
  response.writeHead(200, { etag: etag(bytes), 'content-length': String(bytes.length) });
  if (request.method === 'GET') servedFiles.push({ key, bytes });
  response.end(request.method === 'HEAD' ? undefined : bytes);
});

beforeAll(async () => {
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  env = { ...process.env, OSS_ACCESS_KEY_ID: 'local-test', OSS_ACCESS_KEY_SECRET: 'local-fixture',
    OSS_STS_ROLE_ARN: 'local-role', OSS_BUCKET: bucket, OSS_REGION: 'oss-cn-shenzhen',
    OSS_ENDPOINT: endpoint, OSS_PUBLIC_BASE_URL: 'https://design.example.test' };
});
afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>(resolve => server.close(() => resolve()));
});
beforeEach(() => {
  vi.clearAllMocks();
  contents.clear();
  servedFiles.length = 0;
  changeBeforeCopy = false;
  contents.set(input.objectKey, Buffer.from('confirmed contents'));
});

it('按来源 ETag 复制，登记后打包始终读取正式文件', async () => {
  const original = contents.get(input.objectKey)!;
  const design = await recordOrderItemDesign(input, actor, env);
  const key = new URL(design.fileUrl).pathname.slice(1);
  expect(key).toMatch(/^design\/order\/item\/confirmed-.*\.cdr$/);
  expect(copyHeaders['x-oss-copy-source-if-match']).toBe(etag(original));
  expect(copyHeaders['if-match']).toBeUndefined();
  expect(database.tx.orderLog.create).toHaveBeenCalledWith(expect.objectContaining({
    data: expect.objectContaining({ changedFields: { design: { before: null, after: expect.objectContaining({ etag: etag(original) }) } } }),
  }));
  contents.set(input.objectKey, Buffer.from('next draft'));
  const zip = await uploadBundleZip({ bundleId: 'checked', files: [{ ...design, orderNo: 'order' }] }, { mockMode: false, env });
  expect(zip.isMock).toBe(false);
  expect(contents.get('bundles/checked.zip')?.subarray(0, 2).toString()).toBe('PK');
  expect(servedFiles).toEqual([{ key, bytes: original }]);
});

it('HEAD 后来源版本变化时识别 SDK 返回的 412 并停止登记', async () => {
  changeBeforeCopy = true;
  await expect(recordOrderItemDesign(input, actor, env)).rejects.toThrow('上传文件已改变');
  expect([...contents.keys()]).toEqual([input.objectKey]);
  expect(database.db.$transaction).not.toHaveBeenCalled();
});

it('打印用的签名地址沿用已登记的图片地址', async () => {
  const image = { ...input, fileType: 'IMAGE' as const, fileName: 'proof.jpg',
    objectKey: 'upload-tmp/order/item/image-cdf0e67a-172a-49c4-9ad4-b66a96e9d18f.jpg' };
  contents.set(image.objectKey, Buffer.from('preview fixture'));
  const design = await recordOrderItemDesign(image, actor, env);
  // SDK 的签名 URL 要求域名；这里只生成 URL，不访问外部地址。
  const readUrl = new URL(signDesignReadUrl(design.fileUrl, { ...env, OSS_ENDPOINT: 'https://oss.example.test' }));
  expect(readUrl.pathname).toBe(new URL(design.fileUrl).pathname);
  expect(readUrl.pathname).toMatch(/^\/design\/order\/item\/confirmed-.*\.jpg$/);
  expect(readUrl.searchParams.has('Signature')).toBe(true);
});

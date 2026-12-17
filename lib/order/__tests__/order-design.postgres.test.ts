import { createHash, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { DesignFileType, Role } from '@/generated/prisma/enums';
import { db } from '@/lib/db';
import { listOrderItemDesigns, recordOrderItemDesign, removeOrderItemDesign } from '@/lib/order-design';
import { rejectFactoryOrder } from '../admin-workflow';
import { createExternalDraft, createFixtureUser, disposableDatabase, submitWithLatestQuote, type FixtureActor } from './fixtures/external-order';

vi.mock('server-only', () => ({}));
vi.mock('@/lib/notification/dispatch', () => ({ dispatchNotification: vi.fn(), enqueueNotificationInTransaction: vi.fn() }));

const postgres = disposableDatabase ? describe : describe.skip;
const prefix = `order_design_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
let admin: FixtureActor;
let sales: FixtureActor;
let otherSales: FixtureActor;

beforeAll(async () => {
  if (!disposableDatabase) return;
  admin = await createFixtureUser(`${prefix}_admin`, Role.ADMIN, '设计文件管理员');
  sales = await createFixtureUser(`${prefix}_sales`, Role.SALES, '设计文件销售');
  otherSales = await createFixtureUser(`${prefix}_other`, Role.SALES, '其他销售');
});

async function draftItem(quantity = 1000) {
  const orderId = await createExternalDraft(sales, { quantity, unitsPerBag: 10 });
  const item = await db.orderItem.findFirstOrThrow({ where: { orderId }, orderBy: { sequence: 'asc' } });
  return { orderId, orderItemId: item.id };
}

postgres('读取款式已保存的设计文件', () => {
  it('创建人和管理员按上传顺序读取，CDR 不返回下载地址，其他销售不能读取', async () => {
    const { orderItemId } = await draftItem();
    await db.orderItemDesign.deleteMany({ where: { orderItemId } });
    for (const [index, [fileName, fileType]] of ([['正面.png', DesignFileType.IMAGE], ['源文件.cdr', DesignFileType.CDR]] as const).entries()) {
      await db.orderItemDesign.create({ data: {
        orderItemId, fileName, fileType, fileSize: BigInt(2048), uploadedBy: sales.id,
        fileUrl: `https://example.test/design/${fileName}`, uploadedAt: new Date(Date.UTC(2026, 0, 1, 0, index)),
      } });
    }
    const expected = [
      expect.objectContaining({ fileName: '正面.png', fileType: 'IMAGE', fileSize: '2048', fileUrl: 'https://example.test/design/正面.png' }),
      expect.objectContaining({ fileName: '源文件.cdr', fileType: 'CDR', fileSize: '2048', fileUrl: '' }),
    ];
    await expect(listOrderItemDesigns(orderItemId, sales)).resolves.toEqual(expected);
    await expect(listOrderItemDesigns(orderItemId, admin)).resolves.toEqual(expected);
    await expect(listOrderItemDesigns(orderItemId, otherSales)).rejects.toThrow('款式不存在，或不属于你创建的工单');
    await expect(listOrderItemDesigns(randomUUID(), admin)).rejects.toThrow('款式不存在，或不属于你创建的工单');
  });
});

// 本机 HTTP 只代替对象存储的读写，登记、加锁和写库都走正式实现。
const stored = new Map<string, Buffer>();
let copies = 0;
const storage = createServer((request, response) => {
  const key = decodeURIComponent(new URL(request.url!, 'http://localhost').pathname.slice(1));
  const source = request.headers['x-oss-copy-source'];
  const bytes = stored.get(typeof source === 'string' ? decodeURIComponent(source).slice('/test-design/'.length) : key);
  request.resume();
  if (!bytes) { response.writeHead(404).end(); return; }
  const etag = `"${createHash('md5').update(bytes).digest('hex').toUpperCase()}"`;
  if (request.method === 'HEAD') { response.writeHead(200, { etag, 'content-length': String(bytes.length) }).end(); return; }
  copies += 1;
  stored.set(key, bytes);
  response.writeHead(200, { 'content-type': 'application/xml' })
    .end(`<CopyObjectResult><ETag>${etag}</ETag><LastModified>2026-08-01T00:00:00Z</LastModified></CopyObjectResult>`);
});
let storageEnv: NodeJS.ProcessEnv;

/** 每次上传都重新签发临时地址，内容相同。 */
function upload(target: { orderId: string; orderItemId: string }, clientUploadId?: string, fileName = '正面.png') {
  const objectKey = `upload-tmp/${target.orderId}/${target.orderItemId}/image-${randomUUID()}.png`;
  stored.set(objectKey, Buffer.from('same artwork'));
  return recordOrderItemDesign({ ...target, objectKey, fileType: DesignFileType.IMAGE, fileName, clientUploadId }, sales, storageEnv);
}

async function recordedFacts({ orderId, orderItemId }: { orderId: string; orderItemId: string }) {
  const [designs, logs] = await Promise.all([
    db.orderItemDesign.findMany({ where: { orderItemId, fileName: { not: 'fixture.png' } }, orderBy: { uploadedAt: 'asc' } }),
    db.orderLog.count({ where: { orderId, remark: { startsWith: '上传设计图：' } } }),
  ]);
  return { ids: designs.map((design) => design.id), logs };
}

postgres('登记设计文件', () => {
  beforeAll(async () => {
    await new Promise<void>((resolve) => storage.listen(0, '127.0.0.1', resolve));
    storageEnv = { ...process.env, OSS_ACCESS_KEY_ID: 'local-test', OSS_ACCESS_KEY_SECRET: 'local-fixture', OSS_STS_ROLE_ARN: 'local-role',
      OSS_BUCKET: 'test-design', OSS_REGION: 'oss-cn-shenzhen', OSS_PUBLIC_BASE_URL: 'https://design.example.test',
      OSS_ENDPOINT: `http://127.0.0.1:${(storage.address() as AddressInfo).port}` };
  });
  afterAll(async () => {
    storage.closeAllConnections();
    await new Promise<void>((resolve) => storage.close(() => resolve()));
  });

  it('没有收到登记结果后重新上传同一文件，返回原记录，不再复制文件或写日志', async () => {
    const target = await draftItem();
    const clientUploadId = randomUUID();
    const first = await upload(target, clientUploadId);
    const copiesAfterFirst = copies;
    const again = await upload(target, clientUploadId);
    expect(again).toEqual(first);
    expect(copies).toBe(copiesAfterFirst);
    expect(await recordedFacts(target)).toEqual({ ids: [first.id], logs: 1 });
  });

  it('两次登记同时到达时只保存一份', async () => {
    const target = await draftItem();
    const clientUploadId = randomUUID();
    const results = await Promise.all(Array.from({ length: 4 }, () => upload(target, clientUploadId)));
    expect(new Set(results.map((design) => design.id)).size).toBe(1);
    expect(await recordedFacts(target)).toEqual({ ids: [results[0]!.id], logs: 1 });
  });

  it('使用者再次选择同一文件时照常另存一份；旧页面没有带编号时也能登记', async () => {
    const target = await draftItem();
    const chosenTwice = [await upload(target, randomUUID()), await upload(target, randomUUID())];
    const fromOldPage = [await upload(target), await upload(target)];
    expect(await recordedFacts(target)).toEqual({ ids: [...chosenTwice, ...fromOldPage].map((design) => design.id), logs: 4 });
  });

  it('驳回补正重复登记时，工单版本只增加一次', async () => {
    // 2,200 个的快递费需要人工核价，提交后停在待工厂确认，才能驳回。
    const target = await draftItem(2200);
    await submitWithLatestQuote(target.orderId, sales);
    await rejectFactoryOrder({ orderId: target.orderId, reasonCode: 'DESIGN_ERROR', reasonNote: '设计图需调整', affectedFigs: [1], idempotencyKey: randomUUID() }, admin);
    const versions = () => db.order.findUniqueOrThrow({ where: { id: target.orderId }, select: { revision: true, editVersion: true } });
    const before = await versions();
    const clientUploadId = randomUUID();
    await upload(target, clientUploadId);
    await upload(target, clientUploadId);
    expect(await versions()).toEqual({ revision: before.revision + 1, editVersion: before.editVersion + 1 });
  });

  it('同一编号不能用来登记另一个文件，也不影响其他款式', async () => {
    const target = await draftItem();
    const other = await draftItem();
    const clientUploadId = randomUUID();
    const first = await upload(target, clientUploadId);
    await expect(upload(target, clientUploadId, '背面.png')).rejects.toThrow('请重新选择文件后上传');
    const elsewhere = await upload(other, clientUploadId);
    expect(elsewhere.id).not.toBe(first.id);
    expect(await recordedFacts(target)).toEqual({ ids: [first.id], logs: 1 });
    expect(await recordedFacts(other)).toEqual({ ids: [elsewhere.id], logs: 1 });
  });

  it('删除后用同一编号重新上传会重新登记', async () => {
    const target = await draftItem();
    const clientUploadId = randomUUID();
    const first = await upload(target, clientUploadId);
    await removeOrderItemDesign(first.id, sales);
    const again = await upload(target, clientUploadId);
    expect(await recordedFacts(target)).toEqual({ ids: [again.id], logs: 2 });
  });
});

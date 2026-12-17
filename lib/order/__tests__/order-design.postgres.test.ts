import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { DesignFileType, Role } from '@/generated/prisma/enums';
import { db } from '@/lib/db';
import { listOrderItemDesigns } from '@/lib/order-design';
import { createExternalDraft, createFixtureUser, disposableDatabase, type FixtureActor } from './fixtures/external-order';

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

async function draftItem() {
  const orderId = await createExternalDraft(sales, { quantity: 1000, unitsPerBag: 10 });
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

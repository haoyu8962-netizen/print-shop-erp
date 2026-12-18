import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { Role } from '@/generated/prisma/enums';
import { saveOrderPlateDetailSchema } from '@/lib/auth/schemas';
import { db } from '@/lib/db';
import { saveOrderPlateDetail } from '../commercial-details';
import { createExternalDraft, createFixtureUser, disposableDatabase, submitWithLatestQuote, type FixtureActor } from './fixtures/external-order';

vi.mock('server-only', () => ({}));
vi.mock('@/lib/notification/dispatch', () => ({ dispatchNotification: vi.fn(), enqueueNotificationInTransaction: vi.fn() }));

const postgres = disposableDatabase ? describe : describe.skip;
const prefix = `plate_amount_${randomUUID().replaceAll('-', '').slice(0, 16)}`;
const UNIT_PRICE_LIMIT = '制版单价不能超过 99,999,999.99 元';

postgres.sequential('制版单价与总额范围 · 真实数据库', { timeout: 30_000 }, () => {
  let admin: FixtureActor;
  let sales: FixtureActor;

  beforeAll(async () => {
    admin = await createFixtureUser(`${prefix}_admin`, Role.ADMIN, '制版收费管理员');
    sales = await createFixtureUser(`${prefix}_sales`, Role.SALES, '制版收费销售');
  });

  async function submitted() {
    const orderId = await createExternalDraft(sales, { quantity: 1000, unitsPerBag: 10 });
    await submitWithLatestQuote(orderId, sales);
    return orderId;
  }
  const readOrder = (orderId: string) => db.order.findUniqueOrThrow({ where: { id: orderId },
    include: { items: { include: { plateDetails: true } }, customerCharges: { where: { businessKey: { startsWith: 'PLATE_DETAIL:' } } } } });
  async function facts(orderId: string) {
    const order = await readOrder(orderId);
    return { total: order.totalAmount.toFixed(2), revision: order.revision, priceRevision: order.priceRevision,
      details: order.items[0]!.plateDetails.map((row) => [row.quantity, row.unitPrice.toFixed(2), row.amount.toFixed(2)]),
      charges: order.customerCharges.map((row) => [row.quantity?.toFixed(0), row.unitPrice?.toFixed(2), row.amount?.toFixed(2)]) };
  }
  async function command(orderId: string, unitPrice: string, quantity = 1, plateDetailId: string | null = null) {
    const order = await readOrder(orderId);
    return { orderId, orderItemId: order.items[0]!.id, plateDetailId, expectedPriceRevision: order.priceRevision,
      name: '烫金版', plateGroupId: null, specification: null, quantity, unitPrice, remark: null };
  }

  it('通过校验的最大单价可以保存，明细与收费行金额一致', async () => {
    const orderId = await submitted();
    const before = await facts(orderId);
    const parsed = saveOrderPlateDetailSchema.parse(await command(orderId, '99999999.99'));
    await saveOrderPlateDetail(parsed, admin);
    const after = await facts(orderId);
    expect(after.details).toEqual([[1, '99999999.99', '99999999.99']]);
    expect(after.charges).toEqual([['1', '99999999.99', '99999999.99']]);
    expect((Number(after.total) - Number(before.total)).toFixed(2)).toBe('99999999.99');
  });

  it('新增和修改时单价超过上限都说明原因，工单不变', async () => {
    const orderId = await submitted();
    await expect(saveOrderPlateDetail(await command(orderId, '100000000.00'), admin)).rejects.toThrow(UNIT_PRICE_LIMIT);
    const { plateDetailId } = await saveOrderPlateDetail(await command(orderId, '30.00'), admin);
    const before = await facts(orderId);
    await expect(saveOrderPlateDetail(await command(orderId, '100000000.00', 1, plateDetailId), admin)).rejects.toThrow(UNIT_PRICE_LIMIT);
    expect(await facts(orderId)).toEqual(before);
  });

  it('单价在范围内而数量使总额超出时单独提示总额，工单不变', async () => {
    const orderId = await submitted();
    const before = await facts(orderId);
    await expect(saveOrderPlateDetail(await command(orderId, '99999999.99', 101), admin)).rejects.toThrow('制版费金额超出系统允许范围');
    expect(await facts(orderId)).toEqual(before);
  });
});

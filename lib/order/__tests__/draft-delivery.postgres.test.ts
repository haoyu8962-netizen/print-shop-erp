import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { Role } from '@/generated/prisma/enums';
import { db } from '@/lib/db';
import { setOrderSfCollect } from '@/lib/order';
import { createExternalDraft, createFixtureUser, createSampleShipmentDraft, disposableDatabase, submitWithLatestQuote, type FixtureActor } from './fixtures/external-order';

vi.mock('server-only', () => ({}));
vi.mock('@/lib/notification/dispatch', () => ({ dispatchNotification: vi.fn(), enqueueNotificationInTransaction: vi.fn() }));

const postgres = disposableDatabase ? describe : describe.skip;
const prefix = `draft_delivery_${randomUUID().replaceAll('-', '').slice(0, 16)}`;

postgres.sequential('未提交草稿切换配送方式 · 真实数据库', { timeout: 30_000 }, () => {
  let admin: FixtureActor;
  let sales: FixtureActor;

  beforeAll(async () => {
    admin = await createFixtureUser(`${prefix}_admin`, Role.ADMIN, '草稿配送管理员');
    sales = await createFixtureUser(`${prefix}_sales`, Role.SALES, '草稿配送销售');
  });

  const read = (id: string) => db.order.findUniqueOrThrow({ where: { id }, include: {
    shipments: { orderBy: { sequence: 'asc' } }, customerCharges: { include: { category: true }, orderBy: { businessKey: 'asc' } },
    pricingRevisions: true, logs: { where: { action: 'UPDATE' }, orderBy: { createdAt: 'asc' } } } });
  const facts = async (id: string) => {
    const order = await read(id);
    return { status: order.status, sfCollect: order.isSfCollect, carriers: order.shipments.map(shipment => shipment.carrierCode), priceRevision: order.priceRevision,
      revisions: order.pricingRevisions.length, charges: order.customerCharges.length, quoted: order.quotedFee, confirmed: order.confirmedFee, total: order.totalAmount.toFixed(2) };
  };
  const charges = async (id: string) => Object.fromEntries((await read(id)).customerCharges.map(charge => [charge.businessKey, [charge.status, charge.amount?.toFixed(2) ?? null]]));
  const unquoted = { status: 'DRAFT', priceRevision: 0, revisions: 0, charges: 0, quoted: null, confirmed: null, total: '0.00' };

  const drafts = {
    普通: (isSfCollect: boolean) => createExternalDraft(sales, { quantity: 1000, unitsPerBag: 10, isSfCollect, secondShipmentQuantity: 400 }),
    寄样: (isSfCollect: boolean) => createSampleShipmentDraft(sales, isSfCollect),
  };

  for (const purpose of ['普通', '寄样'] as const) for (const role of ['销售本人', '管理员'] as const) {
    it(`${purpose}草稿由${role}往返切换，只保存配送方式和默认物流公司`, async () => {
      const actor = role === '管理员' ? admin : sales;
      const id = await drafts[purpose](false);
      const carriers = (code: string) => purpose === '普通' ? [code, code] : [code];
      expect(await setOrderSfCollect(id, true, actor)).toMatchObject({ changed: true, changedFields: ['isSfCollect'] });
      expect(await facts(id)).toEqual({ ...unquoted, sfCollect: true, carriers: carriers('SF') });
      expect(await setOrderSfCollect(id, false, actor)).toMatchObject({ changed: true, changedFields: ['isSfCollect'] });
      expect(await facts(id)).toEqual({ ...unquoted, sfCollect: false, carriers: carriers('ZTO') });
      expect((await read(id)).logs.map(log => [log.operatorId, log.remark, log.changedFields])).toEqual([
        [actor.id, '标记顺丰到付（自行预约）', { isSfCollect: { before: false, after: true } }],
        [actor.id, '取消顺丰到付', { isSfCollect: { before: true, after: false } }],
      ]);
    });
  }

  it('寄付草稿改为到付后提交，快递费免收并带确认信息，纸箱费照收', async () => {
    const id = await drafts.普通(false);
    await setOrderSfCollect(id, true, sales);
    expect((await submitWithLatestQuote(id, sales)).offered.completeness).toBe('COMPLETE');
    const submitted = await charges(id);
    for (const sequence of [1, 2]) {
      expect(submitted[`SHIPMENT:${sequence}:SHIPPING_FEE`]).toEqual(['WAIVED', '0.00']);
      expect(submitted[`SHIPMENT:${sequence}:PACKING_MATERIAL`]).toEqual(['ESTIMATED', expect.any(String)]);
    }
    expect(await facts(id)).toMatchObject({ sfCollect: true, carriers: ['SF', 'SF'] });
  });

  it('到付草稿改为寄付后提交，与建单时直接选择寄付的金额一致', async () => {
    const changed = await drafts.普通(true);
    await setOrderSfCollect(changed, false, sales);
    const direct = await drafts.普通(false);
    const [first, second] = [await submitWithLatestQuote(changed, sales), await submitWithLatestQuote(direct, sales)];
    expect(first.offered).toMatchObject({ total: second.offered.total, completeness: second.offered.completeness });
    expect(await charges(changed)).toEqual(await charges(direct));
    expect((await charges(changed))['SHIPMENT:1:SHIPPING_FEE']![0]).not.toBe('WAIVED');
  });

  it('寄样草稿改为到付后提交只收纸箱费', async () => {
    const id = await drafts.寄样(false);
    await setOrderSfCollect(id, true, sales);
    await submitWithLatestQuote(id, sales);
    const submitted = await charges(id);
    expect(submitted['SHIPMENT:1:SHIPPING_FEE']![1]).toBe('0.00');
    expect((await facts(id)).total).toBe(submitted['SHIPMENT:1:PACKING_MATERIAL']![1]);
  });

  it('其他销售不能修改；打样仍不提供切换', async () => {
    const other = await createFixtureUser(`${prefix}_other`, Role.SALES, '其他销售');
    const id = await drafts.普通(false);
    await expect(setOrderSfCollect(id, true, other)).rejects.toThrow('工单不存在或无权访问');
    expect((await facts(id)).sfCollect).toBe(false);
    const proof = await createExternalDraft(sales, { purpose: 'PROOF', quantity: 1000, unitsPerBag: 1 });
    await expect(setOrderSfCollect(proof, true, sales)).rejects.toThrow('打样配送费用已包含在整单总价中');
  });

  it('已提交的工单缺少物流收费时仍拒绝切换', async () => {
    const id = await drafts.普通(false);
    await submitWithLatestQuote(id, sales);
    await db.order.update({ where: { id }, data: { status: 'REJECTED' } });
    await db.orderCustomerCharge.deleteMany({ where: { orderId: id } });
    await expect(setOrderSfCollect(id, true, sales)).rejects.toThrow('快递/耗材收费明细不完整');
    expect((await facts(id)).sfCollect).toBe(false);
  });
});

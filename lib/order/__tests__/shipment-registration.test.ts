import { beforeEach, describe, expect, it, vi } from 'vitest';
import sharp from 'sharp';
import { Decimal } from '@/generated/prisma/internal/prismaNamespace';
import { Role } from '@/generated/prisma/enums';
import { backgroundJobsMode } from '@/lib/background-jobs/mode';
import { dispatchNotification } from '@/lib/notification/dispatch';
const mocks = vi.hoisted(() => ({ tx: { $executeRaw: vi.fn(), order: { findUnique: vi.fn(), findUniqueOrThrow: vi.fn(), update: vi.fn() }, orderShipment: { update: vi.fn() }, orderShipmentLabel: { create: vi.fn() }, orderCustomerCharge: { findMany: vi.fn() }, orderLog: { findFirst: vi.fn(), create: vi.fn() } }, ship: vi.fn(), settle: vi.fn(), ready: vi.fn() }));
vi.mock('@/lib/notification/dispatch', () => ({ dispatchNotification: vi.fn() }));
vi.mock('@/lib/db', () => ({ db: { $transaction: (work: (tx: typeof mocks.tx) => unknown) => work(mocks.tx) } }));
vi.mock('@/lib/order', () => ({ OrderInvariantError: class extends Error {}, shipOrder: mocks.ship, assertShipOrderReadinessInTx: mocks.ready }));
vi.mock('@/lib/order/admin-workflow', () => ({ settleFactoryOrder: mocks.settle }));
vi.mock('@/lib/background-jobs/mode', () => ({ backgroundJobsMode: vi.fn() }));
import { registerShipment, normalizeShipmentImage } from '../shipment-registration';
import { shipmentRegistrationSchema } from '../shipment-registration-schema';
const actor = { id: 'admin', role: Role.ADMIN };
const input = { orderId: 'order', shipmentId: 's1', expectedVersion: 0, expectedRevision: 1, expectedEditVersion: 1, expectedWorkOrderVersion: 1, expectedPriceRevision: 1, idempotencyKey: '5d5cd706-2c98-40ce-b260-535cd76ebc90', trackingNo: 'ZTO123', carrierCode: 'ZTO' as const, carrierName: '', confirm: true };
const row = { id: 's1', sequence: 1, registrationVersion: 0, status: 'PLANNED', carrierCode: null, carrierName: null, trackingNo: null, weightKg: null };
beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(backgroundJobsMode).mockReturnValue('durable');
  mocks.tx.order.findUnique.mockResolvedValue({ id: 'order', orderNo: 'GD1', shipments: [row], status: 'PACKING', pricingStatus: 'AUTO_CONFIRMED', confirmedFee: new Decimal(25), revision: 1, editVersion: 1, workOrderVersion: 1, priceRevision: 1 });
  mocks.tx.order.findUniqueOrThrow.mockResolvedValue({ revision: 2, workOrderVersion: 1, confirmedFee: new Decimal(25) });
  mocks.tx.orderShipment.update.mockImplementation(({ data }) => ({ ...row, ...data }));
  mocks.tx.orderCustomerCharge.findMany.mockResolvedValue(charges('20', '5'));
});
const charges = (shipping: string, packing: string) => [
  { businessKey: 'SHIPMENT:1:PACKING_MATERIAL', amount: new Decimal(packing) }, { businessKey: 'SHIPMENT:1:SHIPPING_FEE', amount: new Decimal(shipping) },
];
describe('shipment registration', () => {
  it('rejects non administrators before accessing data', async () => {
    await expect(registerShipment(input, { ...actor, role: Role.SALES })).rejects.toThrow();
    expect(mocks.tx.order.findUnique).not.toHaveBeenCalled();
  });
  it('requires tracking and carrier on confirmation', () => {
    expect(shipmentRegistrationSchema.safeParse({ ...input, trackingNo: '' }).success).toBe(false);
    expect(shipmentRegistrationSchema.safeParse({ ...input, carrierCode: 'OTHER' }).success).toBe(false);
  });
  it('saves a draft without shipping or settling', async () => {
    await registerShipment({ ...input, confirm: false }, actor);
    expect(mocks.tx.$executeRaw).toHaveBeenCalledOnce();
    expect(mocks.tx.$executeRaw.mock.calls[0][1]).toContain('order');
    expect(mocks.tx.$executeRaw.mock.calls[0][1]).not.toContain('settlement-cutoff');
    expect(mocks.ship).not.toHaveBeenCalled(); expect(mocks.settle).not.toHaveBeenCalled();
    expect(mocks.tx.orderShipment.update.mock.calls[0][0].data.status).toBeUndefined();
  });
  it('keeps the order open when another address is pending', async () => {
    vi.mocked(backgroundJobsMode).mockReturnValue('inline');
    const order = await mocks.tx.order.findUnique();
    mocks.tx.order.findUnique.mockResolvedValue({ ...order, shipments: [row, { ...row, id: 's2', sequence: 2 }] });
    await registerShipment(input, actor);
    expect(mocks.tx.$executeRaw.mock.calls[0][1]).toContain('settlement-cutoff');
    expect(mocks.ready).toHaveBeenCalled(); expect(mocks.ship).not.toHaveBeenCalled(); expect(mocks.settle).not.toHaveBeenCalled();
    expect(dispatchNotification).not.toHaveBeenCalled();
  });
  it.each([
    ['  ZTO-MAIN  ', 'ZTO-MAIN'],
    ['   ', '未填'],
    [null, '未填'],
  ])('最后确认第二地址时，即时通知只使用主运单号 %s，重试只通知一次', async (trackingNo, expected) => {
    vi.mocked(backgroundJobsMode).mockReturnValue('inline');
    const order = await mocks.tx.order.findUnique();
    const secondary = { ...row, id: 's2', sequence: 2 };
    mocks.tx.order.findUnique.mockResolvedValue({
      ...order, shipments: [{ ...row, status: 'SHIPPED', trackingNo }, secondary],
    });
    mocks.tx.orderShipment.update.mockImplementation(({ data }) => ({ ...secondary, ...data }));
    const command = { ...input, shipmentId: secondary.id, trackingNo: 'ZTO-SECOND' };
    await registerShipment(command, actor);
    const changedFields = mocks.tx.orderLog.create.mock.calls[0][0].data.changedFields;
    mocks.tx.orderLog.findFirst.mockResolvedValue({ changedFields });
    expect((await registerShipment(command, actor)).replay).toBe(true);
    expect(mocks.ship).toHaveBeenCalledTimes(1);
    expect(mocks.settle).toHaveBeenCalledTimes(1);
    expect(dispatchNotification).toHaveBeenCalledTimes(1);
    expect(dispatchNotification).toHaveBeenCalledWith('ORDER_SHIPPED',
      { orderId: order.id, orderNo: order.orderNo, trackingNo: expected },
      { dedupeKey: 'notification:ORDER_SHIPPED:order' });
  });
  it('主地址最后确认时，整单发货与即时通知均使用刚保存的主运单号', async () => {
    vi.mocked(backgroundJobsMode).mockReturnValue('inline');
    const order = await mocks.tx.order.findUnique();
    mocks.tx.order.findUnique.mockResolvedValue({
      ...order, shipments: [
        { ...row, trackingNo: 'ZTO-DRAFT' },
        { ...row, id: 's2', sequence: 2, status: 'SHIPPED', trackingNo: 'ZTO-SECOND' },
      ],
    });
    await registerShipment(input, actor);
    expect(mocks.ship.mock.calls[0][2].trackingNo).toBe(input.trackingNo);
    expect(dispatchNotification).toHaveBeenCalledExactlyOnceWith('ORDER_SHIPPED',
      { orderId: order.id, orderNo: order.orderNo, trackingNo: input.trackingNo },
      { dedupeKey: 'notification:ORDER_SHIPPED:order' });
  });
  it('ships and settles on the final address using the same transaction', async () => {
    const result = await registerShipment(input, actor);
    expect(result.completed).toBe(true);
    expect(dispatchNotification).not.toHaveBeenCalled();
    expect(mocks.ship.mock.calls[0][4]).toBe(mocks.tx);
    expect(mocks.settle.mock.calls[0][2]).toBe(mocks.tx);
    expect(mocks.tx.$executeRaw.mock.invocationCallOrder[0]).toBeLessThan(mocks.tx.order.findUnique.mock.invocationCallOrder[0]);
  });
  // 寄样首重默认（DECISIONS 2026-09-30）：登记发货把已存的默认 1kg 原样交给 shipOrder；
  // shipOrder 按重量值判断，等于默认首重就保留标记（见 lib/__tests__/order.test.ts）。
  it('forwards the stored sample default weight unchanged to shipOrder', async () => {
    const order = await mocks.tx.order.findUnique();
    mocks.tx.order.findUnique.mockResolvedValue({ ...order, shipments: [{ ...row, weightKg: new Decimal('1') }] });
    mocks.tx.orderShipment.update.mockImplementation(({ data }) => ({ ...row, weightKg: new Decimal('1'), ...data }));
    await registerShipment(input, actor);
    expect(mocks.ship.mock.calls[0][2].shipments).toEqual([{ shipmentId: 's1', trackingNo: 'ZTO123', weightKg: '1' }]);
  });
  it('rejects stale and cross-order shipment ids', async () => {
    await expect(registerShipment({ ...input, expectedRevision: 2 }, actor)).rejects.toThrow('已被修改');
    await expect(registerShipment({ ...input, shipmentId: 'foreign' }, actor)).rejects.toThrow('找不到');
    expect(mocks.tx.orderShipment.update).not.toHaveBeenCalled();
  });
  it('keeps the agreed SF collect carrier when correcting a settled shipment', async () => {
    const order = await mocks.tx.order.findUnique();
    mocks.tx.order.findUnique.mockResolvedValue({ ...order, status: 'SETTLED', isSfCollect: true, shipments: [{ ...row, status: 'SHIPPED', carrierCode: 'SF' }] });
    await expect(registerShipment({ ...input, confirm: false }, actor)).rejects.toThrow('顺丰到付');
    expect(mocks.tx.orderShipment.update).not.toHaveBeenCalled();
    await registerShipment({ ...input, confirm: false, carrierCode: 'SF', trackingNo: 'SF123' }, actor);
    expect(mocks.tx.orderShipment.update).toHaveBeenCalledTimes(1);
    expect(mocks.settle).not.toHaveBeenCalled();
  });
  it('到付工单保留已发货地址的原物流公司时可以更正单号，换成其他公司则拒绝', async () => {
    const order = await mocks.tx.order.findUnique();
    const shipped = { ...row, status: 'SHIPPED', carrierCode: 'OTHER', carrierName: '德邦快递', trackingNo: 'DB1' };
    mocks.tx.order.findUnique.mockResolvedValue({ ...order, isSfCollect: true, shipments: [shipped, { ...row, id: 's2', sequence: 2 }] });
    await registerShipment({ ...input, confirm: false, carrierCode: 'OTHER', carrierName: '德邦快递', trackingNo: 'DB2' }, actor);
    expect(mocks.tx.orderShipment.update.mock.calls[0][0].data).toMatchObject({ trackingNo: 'DB2', carrierCode: 'OTHER', carrierName: '德邦快递' });
    for (const changed of [{ carrierCode: 'OTHER' as const, carrierName: '跨越速运' }, { carrierCode: 'ZTO' as const, carrierName: '' }]) {
      await expect(registerShipment({ ...input, confirm: false, ...changed }, actor)).rejects.toThrow('本单为顺丰到付');
    }
    expect(mocks.tx.orderShipment.update).toHaveBeenCalledTimes(1);
  });
  it('does not settle when final shipping changes the confirmed charge', async () => {
    mocks.tx.order.findUniqueOrThrow.mockResolvedValue({ revision: 2, workOrderVersion: 1, confirmedFee: new Decimal(30) });
    await expect(registerShipment(input, actor)).rejects.toThrow('物流费用有变化');
    expect(mocks.settle).not.toHaveBeenCalled();
  });
  it('发货后快递费和纸箱费增减相抵、合计不变时也不结算', async () => {
    mocks.tx.orderCustomerCharge.findMany.mockResolvedValueOnce(charges('20', '5')).mockResolvedValueOnce(charges('21', '4'));
    await expect(registerShipment(input, actor)).rejects.toThrow('物流费用有变化');
    expect(mocks.settle).not.toHaveBeenCalled();
  });
  it('rejects uncompleted production and pending price confirmation', async () => {
    const order = await mocks.tx.order.findUnique();
    mocks.tx.order.findUnique.mockResolvedValue({ ...order, status: 'RELEASED' });
    await expect(registerShipment(input, actor)).rejects.toThrow('尚未完工');
    mocks.tx.order.findUnique.mockResolvedValue({ ...order, pricingStatus: 'PENDING_ADMIN_CONFIRMATION' });
    await expect(registerShipment(input, actor)).rejects.toThrow('费用尚未确认');
  });
  it('does not write shipment when production readiness fails', async () => {
    mocks.ready.mockRejectedValue(new Error('pending change'));
    await expect(registerShipment(input, actor)).rejects.toThrow('pending change');
    expect(mocks.tx.orderShipment.update).not.toHaveBeenCalled();
  });
  it('replays the identical command without writing or settling twice', async () => {
    await registerShipment(input, actor);
    const changedFields = mocks.tx.orderLog.create.mock.calls[0][0].data.changedFields;
    mocks.tx.orderLog.findFirst.mockResolvedValue({ changedFields });
    mocks.tx.orderShipment.update.mockClear(); mocks.settle.mockClear();
    expect((await registerShipment(input, actor)).replay).toBe(true);
    expect(mocks.tx.orderShipment.update).not.toHaveBeenCalled(); expect(mocks.settle).not.toHaveBeenCalled();
    await expect(registerShipment({ ...input, trackingNo: 'CHANGED' }, actor)).rejects.toThrow('提交内容已变化');
  });
  it('rejects malformed and oversized photos and normalizes valid images', async () => {
    await expect(normalizeShipmentImage(new Uint8Array(600_000))).rejects.toThrow('图片过大');
    await expect(normalizeShipmentImage(new TextEncoder().encode('<svg/>'))).rejects.toThrow('图片无法读取');
    const png = await sharp({ create: { width: 20, height: 20, channels: 3, background: 'white' } }).png().toBuffer();
    const jpg = await normalizeShipmentImage(png);
    expect((await sharp(jpg).metadata()).format).toBe('jpeg');
  });
});

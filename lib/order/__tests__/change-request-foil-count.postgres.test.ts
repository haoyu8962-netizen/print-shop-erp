import { randomUUID } from 'node:crypto';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { Role } from '@/generated/prisma/enums';
import { db } from '@/lib/db';
import { currentDispatchTargets } from '@/lib/production/dispatch-targets';
import { editAdminOrder } from '../admin-edit';
import { adminOrderEditSchema } from '../admin-edit-schema';
import { createOrderChangeRequest, previewOrderChangeRequestPricing, reviewOrderChangeRequest } from '../change-request';
import { amountDifferences, NO_DIFFERENCE, previewAndApprove, readPricedOrder, resolvePendingCharges } from './fixtures/change-request-pricing';
import { createFixtureUser, disposableDatabase, type FixtureActor } from './fixtures/external-order';
import { createSubmittedFoilOrder } from './fixtures/flat-foil-order';

vi.mock('server-only', () => ({}));
vi.mock('@/lib/notification/dispatch', () => ({ dispatchNotification: vi.fn(), enqueueNotificationInTransaction: vi.fn() }));

const postgres = disposableDatabase ? describe : describe.skip;
const prefix = `change_foil_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
const [GOLD, RED, BLACK] = ['亚金', '红色', '黑色'];
const FLAT = 'CUSTOM_SINGLE_FLAT_FOIL' as const;

postgres.sequential('改单增减烫金颜色数量 · 真实数据库', { timeout: 60_000 }, () => {
  let admin: FixtureActor;
  let sales: FixtureActor;

  beforeAll(async () => {
    admin = await createFixtureUser(`${prefix}_admin`, Role.ADMIN, '改颜色管理员');
    sales = await createFixtureUser(`${prefix}_sales`, Role.SALES, '改颜色销售');
  });
  afterEach(async () => { await db.craft.updateMany({ where: { code: 'FLAT_FOIL_DOUBLE' }, data: { isActive: true } }); });

  async function craftCodes(ids: string[]) {
    const crafts = await db.craft.findMany({ where: { id: { in: ids } }, select: { id: true, code: true } });
    return ids.map((id) => crafts.find((craft) => craft.id === id)?.code);
  }
  async function requestColors(orderId: string, front: string[], back?: string[], quantity?: number) {
    const order = await readPricedOrder(orderId);
    return createOrderChangeRequest({ orderId, expectedRevision: order.revision, expectedWorkOrderVersion: order.workOrderVersion, type: 'MODIFY', modifyKind: 'OTHER', reason: '客户改颜色',
      items: [{ operation: 'UPDATE', itemId: order.items[0]!.id, frontFoilColors: front, ...(back ? { backFoilColors: back } : {}), ...(quantity ? { quantity } : {}) }] }, sales);
  }
  /** 香港运费没有自动价，由审核人填写 50.00 元。 */
  async function approve(requestId: string) {
    const quoted = await previewOrderChangeRequestPricing(requestId, admin);
    return previewAndApprove(requestId, admin, freight(quoted));
  }
  const freight = (quoted: Parameters<typeof resolvePendingCharges>[0]) => resolvePendingCharges(quoted, { 'SHIPMENT:1:SHIPPING_FEE': '50.00' });
  const editColors = async (orderId: string, front: string[], back?: string[]) => {
    const order = await readPricedOrder(orderId);
    return adminOrderEditSchema.parse({ orderId, requestId: randomUUID(), expectedRevision: order.revision, expectedWorkOrderVersion: order.workOrderVersion,
      fields: { expectedEditVersion: String(order.editVersion) }, items: [{ operation: 'UPDATE', itemId: order.items[0]!.id, frontFoilColors: front, ...(back ? { backFoilColors: back } : {}) }], pendingChargeResolutions: [] });
  };

  it('单色改双色换成双色工艺，每个加 0.09 元，其他款式不变', async () => {
    const orderId = await createSubmittedFoilOrder(sales, [{ route: FLAT, colors: [GOLD] }, { route: FLAT, colors: [GOLD] }]);
    // 其他工艺保留原有顺序。
    const packing = await db.craft.findUniqueOrThrow({ where: { code: 'PACKING' } });
    const original = await readPricedOrder(orderId);
    await db.orderItem.update({ where: { id: original.items[0]!.id }, data: { crafts: [packing.id, ...original.items[0]!.crafts] } });
    const before = await readPricedOrder(orderId);

    const request = await requestColors(orderId, [GOLD, RED]);
    expect(JSON.stringify((await db.orderChangeRequest.findUniqueOrThrow({ where: { id: request.id } })).proposedChanges)).not.toContain('crafts');
    const { preview } = await approve(request.id);
    const after = await readPricedOrder(orderId);

    expect(await craftCodes(before.items[0]!.crafts)).toEqual(['PACKING', 'FLAT_FOIL_SINGLE']);
    expect(await craftCodes(after.items[0]!.crafts)).toEqual(['PACKING', 'FLAT_FOIL_DOUBLE']);
    expect(after.items[0]).toMatchObject({ frontFoilColors: [GOLD, RED], isDoubleColor: true, isDoubleSided: false });
    // 2000 × 0.09 = 180.00
    expect(after.items[0]!.subtotal.minus(before.items[0]!.subtotal).toFixed(2)).toBe('180.00');
    expect(after.items[1]!.crafts).toEqual(before.items[1]!.crafts);
    expect(after.items[1]!.subtotal.toFixed(2)).toBe(before.items[1]!.subtotal.toFixed(2));
    expect(after.packagingAmount.toFixed(2)).toBe(before.packagingAmount.toFixed(2));
    // 加工费 180.00 + 补核运费 50.00
    expect(after.totalAmount.minus(before.totalAmount).toFixed(2)).toBe('230.00');
    expect(after.totalAmount.toFixed(2)).toBe(preview.newTotal);
    expect(amountDifferences(after)).toEqual(NO_DIFFERENCE);
  });

  it('管理员直接编辑双色改单色，换成单色工艺并减去双色加价', async () => {
    const orderId = await createSubmittedFoilOrder(sales, [{ route: FLAT, colors: [GOLD, RED] }]);
    const before = await readPricedOrder(orderId);
    const draft = await editColors(orderId, [RED]);
    const quoted = (await editAdminOrder(draft, admin, 'preview'))!;
    const command = { ...draft, pendingChargeResolutions: freight({ pendingCharges: quoted.pendingCharges! }) };
    const preview = (await editAdminOrder(command, admin, 'preview'))!;
    expect((await readPricedOrder(orderId)).items[0]!.crafts).toEqual(before.items[0]!.crafts);
    await editAdminOrder({ ...command, expectedQuoteToken: preview.quoteToken, expectedPriceRevision: preview.priceRevision, expectedProductionFactsToken: preview.productionFactsToken }, admin, 'save');
    const after = await readPricedOrder(orderId);
    expect(await craftCodes(after.items[0]!.crafts)).toEqual(['FLAT_FOIL_SINGLE']);
    expect(after.items[0]).toMatchObject({ frontFoilColors: [RED], isDoubleColor: false });
    expect(before.items[0]!.subtotal.minus(after.items[0]!.subtotal).toFixed(2)).toBe('180.00');
    expect(after.totalAmount.toFixed(2)).toBe(preview.newTotal);
  });

  it('只更换颜色时工艺不变，金额不变', async () => {
    const orderId = await createSubmittedFoilOrder(sales, [{ route: FLAT, colors: [GOLD, RED] }]);
    const before = await readPricedOrder(orderId);
    await approve((await requestColors(orderId, [GOLD, BLACK])).id);
    const after = await readPricedOrder(orderId);
    expect(after.items[0]).toMatchObject({ crafts: before.items[0]!.crafts, frontFoilColors: [GOLD, BLACK] });
    expect(after.items[0]!.subtotal.toFixed(2)).toBe(before.items[0]!.subtotal.toFixed(2));
  });

  it.each([
    ['三色没有自动价', [GOLD, RED, BLACK], undefined, '专版烫金三色及以上没有自动价'],
    ['反面烫金', [GOLD], [RED], '专版烫金只能使用正面'],
    ['不留颜色', [], undefined, '专版烫金必须选择至少 1 种烫金颜色'],
  ])('%s时不能申请，也不会改动工单', async (_, front, back, message) => {
    const orderId = await createSubmittedFoilOrder(sales, [{ route: FLAT, colors: [GOLD] }]);
    await expect(requestColors(orderId, front, back)).rejects.toThrow(message);
    await expect(editAdminOrder(await editColors(orderId, front, back), admin, 'preview')).rejects.toThrow(message);
    expect(await db.orderChangeRequest.count({ where: { orderId } })).toBe(0);
  });

  it('目标工艺停用时提示启用；预览后才停用的，批准被拒绝且工单不变', async () => {
    const orderId = await createSubmittedFoilOrder(sales, [{ route: FLAT, colors: [GOLD] }]);
    const disable = () => db.craft.update({ where: { code: 'FLAT_FOIL_DOUBLE' }, data: { isActive: false } });
    await disable();
    await expect(requestColors(orderId, [GOLD, RED])).rejects.toThrow('需要“专版双色平烫”工艺，该工艺不存在或已停用');
    await db.craft.update({ where: { code: 'FLAT_FOIL_DOUBLE' }, data: { isActive: true } });

    const request = await requestColors(orderId, [GOLD, RED]);
    const before = await readPricedOrder(orderId);
    const resolutions = freight(await previewOrderChangeRequestPricing(request.id, admin));
    const preview = await previewOrderChangeRequestPricing(request.id, admin, { pendingChargeResolutions: resolutions });
    await disable();
    await expect(reviewOrderChangeRequest({ requestId: request.id, decision: 'APPROVE', reviewRemark: null, expectedPriceRevision: preview.priceRevision,
      expectedQuoteToken: preview.quoteToken ?? undefined, expectedProductionFactsToken: preview.productionFactsToken, pendingChargeResolutions: resolutions }, admin)).rejects.toThrow('已停用');
    expect((await readPricedOrder(orderId)).items).toEqual(before.items);
  });

  it('同时批准两次只写入一次', async () => {
    const orderId = await createSubmittedFoilOrder(sales, [{ route: FLAT, colors: [GOLD] }]);
    const request = await requestColors(orderId, [GOLD, RED], undefined, 3000);
    const results = await Promise.allSettled([approve(request.id), approve(request.id)]);
    expect(results.some((result) => result.status === 'fulfilled')).toBe(true);
    const after = await readPricedOrder(orderId);
    expect(await db.orderLog.count({ where: { orderId, action: 'CHANGE_REQUEST_APPROVED' } })).toBe(1);
    expect(await craftCodes(after.items[0]!.crafts)).toEqual(['FLAT_FOIL_DOUBLE']);
    expect(amountDifferences(after)).toEqual(NO_DIFFERENCE);
  });

  it('已接单但没有下发和版费时，可以改颜色数量并升级工单版本，排单采用新工艺', async () => {
    const orderId = await createSubmittedFoilOrder(sales, [{ route: FLAT, colors: [GOLD] }], '广东');
    const before = await readPricedOrder(orderId);
    expect(before.status).toBe('CONFIRMED');
    const { preview } = await previewAndApprove((await requestColors(orderId, [GOLD, RED])).id, admin);
    const after = await readPricedOrder(orderId);

    expect(await craftCodes(after.items[0]!.crafts)).toEqual(['FLAT_FOIL_DOUBLE']);
    expect(after).toMatchObject({ status: 'CONFIRMED', workOrderVersion: before.workOrderVersion + 1 });
    expect(after.totalAmount.minus(before.totalAmount).toFixed(2)).toBe('180.00');
    expect(after.totalAmount.toFixed(2)).toBe(preview.newTotal);
    expect(amountDifferences(after)).toEqual(NO_DIFFERENCE);
    const { targets } = await db.$transaction((tx) => currentDispatchTargets(tx, orderId));
    expect(targets.length).toBeGreaterThan(0);
  });

  it('浮雕在同样条件下也可以换颜色', async () => {
    const orderId = await createSubmittedFoilOrder(sales, [{ route: FLAT, colors: [GOLD], technique: 'RELIEF' }], '广东');
    await previewAndApprove((await requestColors(orderId, [RED])).id, admin);
    expect((await readPricedOrder(orderId)).items[0]!.frontFoilColors).toEqual([RED]);
  });

  it.each(['已下发', '已有独立制版费', '独立制版费待定'])('%s的工单不能改变颜色，批准时再次核对', async (condition) => {
    const orderId = await createSubmittedFoilOrder(sales, [{ route: FLAT, colors: [GOLD] }], '广东');
    const request = await requestColors(orderId, [GOLD, RED]);
    const preview = await previewOrderChangeRequestPricing(request.id, admin);
    if (condition === '已下发') {
      await db.order.update({ where: { id: orderId }, data: { status: 'RELEASED' } });
    } else {
      const category = await db.customerChargeCategory.findUniqueOrThrow({ where: { code: 'PLATE_MAKING_FEE' } });
      const amount = condition === '已有独立制版费' ? { status: 'FINAL' as const, amount: '60.00', finalizedById: admin.id, finalizedAt: new Date(), overrideReason: '客户确认版费' } : { status: 'PENDING_AMOUNT' as const };
      await db.orderCustomerCharge.create({ data: { orderId, categoryId: category.id, businessKey: 'ORDER:PLATE_MAKING_FEE:PENDING', description: '制版费', createdById: admin.id, ...amount } });
    }
    const refusal = '请新建工单并由管理员人工确认制版费';
    await expect(previewOrderChangeRequestPricing(request.id, admin)).rejects.toThrow(refusal);
    await expect(reviewOrderChangeRequest({ requestId: request.id, decision: 'APPROVE', reviewRemark: null, expectedPriceRevision: preview.priceRevision,
      expectedQuoteToken: preview.quoteToken ?? undefined, expectedProductionFactsToken: preview.productionFactsToken, pendingChargeResolutions: [] }, admin)).rejects.toThrow(refusal);
  });

  it('浮雕工艺不随颜色数量变化', async () => {
    const orderId = await createSubmittedFoilOrder(sales, [{ route: FLAT, colors: [GOLD], technique: 'RELIEF' }]);
    await approve((await requestColors(orderId, [GOLD, RED])).id);
    expect(await craftCodes((await readPricedOrder(orderId)).items[0]!.crafts)).toEqual(['EMBOSS']);
  });

  it('彩印不能通过修改增加烫金，彩印加烫金不能去掉全部烫金', async () => {
    const plain = await createSubmittedFoilOrder(sales, [{ route: 'COLOR_PRINT', colors: [] }]);
    await expect(requestColors(plain, [GOLD])).rejects.toThrow('计价事实不合法');
    const foil = await createSubmittedFoilOrder(sales, [{ route: 'COLOR_PRINT', colors: [GOLD] }]);
    await expect(requestColors(foil, [])).rejects.toThrow('计价事实不合法');
  });
});

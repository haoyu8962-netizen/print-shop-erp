import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { db } from '@/lib/db';
import { updateCraft } from '@/lib/craft';
import { createOutsourceOrder, markOutsourceReceived } from '@/lib/outsource';
import { getOrderDetail } from '@/lib/order';
import { getAdminOrderByOrderNo } from '@/lib/order/admin-workspace';
import { registerShipment } from '@/lib/order/shipment-registration';
import { maybeCompleteProductionOrder, type ProductionCompletionTx } from '@/lib/production-completion';
import { activateProductionOperationsInTx } from '@/lib/production/operation-materialization-service';
import { currentDispatchTargets } from '@/lib/production/dispatch-targets';
import { progressCraftIdsForReporter } from '@/lib/production/progress-reporter-lane';
import { readProductionRouting } from '@/lib/production/routing';

vi.mock('server-only', () => ({}));
vi.mock('@/lib/notification/dispatch', () => ({ dispatchNotification: vi.fn() }));

const url = process.env.DATABASE_URL;
const isolated = !!url && url === process.env.E2E_DATABASE_URL && new URL(url).pathname.slice(1) === process.env.E2E_DATABASE_CONFIRM_DATABASE && /_e2e_/.test(new URL(url).pathname);
const pg = isolated ? describe : describe.skip;
const prefix = `scope_${randomUUID().replaceAll('-', '')}`;
const admin = { id: `${prefix}_admin`, role: 'ADMIN' as const, displayName: '外协管理员', username: `${prefix}_admin` };

async function craft(isOutsource: boolean) {
  const key = randomUUID();
  return db.craft.create({ data: { code: `SCOPE_${key}`, name: `范围工艺${key}`, isOutsource, sortOrder: 1 } });
}

/** 两款各 1,000 个、不包装；免费重做单发货时没有对客物流费用行。 */
async function releasedOrder(craftIds: readonly [string, string], addresses = 1) {
  const source = await db.order.create({ data: { orderNo: `SCOPE-SRC-${randomUUID()}`, submitterId: `${prefix}_sales`, createdById: admin.id, submitterRole: 'SALES', settlementType: 'EXTERNAL_SALES', status: 'SHIPPED', shippedAt: new Date() } });
  const order = await db.order.create({
    data: {
      orderNo: `SCOPE-${randomUUID()}`, customName: '外协范围回归', submitterId: `${prefix}_sales`, createdById: admin.id, submitterRole: 'SALES',
      kind: 'REWORK', sourceOrderId: source.id, settlementType: 'NO_CHARGE', billingMode: 'NO_CHARGE', status: 'CONFIRMED', simpleProduction: true,
      pricingStatus: 'AUTO_CONFIRMED', pricingConfirmedAt: new Date(), confirmedFee: '0', totalAmount: '0',
      items: { create: craftIds.map((craftId, index) => ({
        name: `范围款${index + 1}`, sequence: index + 1, quantity: 1000, craft: 'PRINT' as const, crafts: [craftId],
        pricingRoute: 'COLOR_PRINT' as const, productStructure: 'STANDARD_ENVELOPE' as const, foilTechnique: 'NONE' as const, hasLocalFoil: false,
        pricingSnapshot: { source: 'FREE_REWORK', version: 1, sourceOrderId: source.id, sourceOrderItemId: source.id },
      })) },
    },
    include: { items: { orderBy: { sequence: 'asc' } } },
  });
  await db.orderPackagingGroup.create({ data: { orderId: order.id, sequence: 1, mode: 'UNPACKED', actualBagCount: 0, lines: { create: order.items.map((item) => ({ orderItemId: item.id, unitsPerBag: 1 })) } } });
  for (let sequence = 1; sequence <= addresses; sequence++) {
    await db.orderShipment.create({ data: { orderId: order.id, sequence, receiverName: `收件人${sequence}`, receiverPhone: '13800138000', receiverAddress: `测试地址${sequence}`,
      lines: { create: order.items.map((item) => ({ orderItemId: item.id, quantity: 1000 / addresses })) } } });
  }
  await db.$transaction((tx) => activateProductionOperationsInTx(tx, order.id, admin, new Date(), { targetStatus: 'RELEASED' }));
  return order;
}

async function outsource(orderId: string, orderItemId: string) {
  return createOutsourceOrder({ idempotencyKey: randomUUID(), orderId, orderItemIds: [orderItemId], itemQuantities: [{ orderItemId, quantity: 1000 }], supplierName: '隔离测试外协厂', supplierContact: null,
    craftDescription: '彩印', specialRequirement: null, totalQty: null, expectedDate: null, amount: null, remark: null }, admin);
}

async function setOutsource(row: { id: string; name: string }, isOutsource: boolean) {
  await updateCraft(row.id, { name: row.name, isOutsource, sortOrder: 1 });
}

async function ship(orderId: string, index: number) {
  const order = await db.order.findUniqueOrThrow({ where: { id: orderId }, include: { shipments: { orderBy: { sequence: 'asc' } } } });
  const shipment = order.shipments[index];
  return registerShipment({ orderId, shipmentId: shipment.id, expectedVersion: shipment.registrationVersion, expectedRevision: order.revision, expectedEditVersion: order.editVersion,
    expectedWorkOrderVersion: order.workOrderVersion, expectedPriceRevision: order.priceRevision, idempotencyKey: randomUUID(), trackingNo: `ZT${index}${randomUUID().slice(0, 8)}`,
    carrierCode: 'ZTO', carrierName: '', confirm: true }, admin);
}

pg.sequential('工单版本固定外协范围 · PostgreSQL', { timeout: 30_000 }, () => {
  beforeAll(async () => {
    await db.user.create({ data: { ...admin, password: 'not-a-login-hash' } });
    await db.user.create({ data: { id: `${prefix}_sales`, username: `${prefix}_sales`, displayName: '范围销售', role: 'SALES', password: 'not-a-login-hash' } });
  });

  it('投产后取消工艺的外协标记，未回货的款式仍阻止完工和发货', async () => {
    const [copper, ice] = [await craft(true), await craft(true)];
    const order = await releasedOrder([copper.id, ice.id]);
    const first = await outsource(order.id, order.items[0].id);
    await setOutsource(ice, false);

    const received = await markOutsourceReceived(first.id, { actualDate: null }, admin);
    expect(received.pendingOutsourceItems).toEqual([{ id: order.items[1].id, sequence: 2, name: '范围款2' }]);
    expect(await db.order.findUniqueOrThrow({ where: { id: order.id } })).toMatchObject({ status: 'RELEASED', completedAt: null });
    expect((await getOrderDetail(order.id, admin))?.uncoveredOutsourceItems.map((item) => item.sequence)).toEqual([2]);
    expect((await getAdminOrderByOrderNo(admin, order.orderNo))?.shipDisabledReason).toContain('外协');
    await expect(ship(order.id, 0)).rejects.toThrow(/外协/);

    const second = await outsource(order.id, order.items[1].id);
    expect((await markOutsourceReceived(second.id, { actualDate: null }, admin)).orderCompleted).toBe(true);
    await ship(order.id, 0);
    expect((await db.orderShipment.findFirstOrThrow({ where: { orderId: order.id } })).status).toBe('SHIPPED');
  });

  it('首票发出后把厂内工艺改为外协，末票仍可发货', async () => {
    const [copper, inHouse] = [await craft(true), await craft(false)];
    const order = await releasedOrder([copper.id, inHouse.id], 2);
    await db.productionProgressStep.updateMany({ where: { orderId: order.id }, data: { status: 'COMPLETED' } });
    const only = await outsource(order.id, order.items[0].id);
    expect((await markOutsourceReceived(only.id, { actualDate: null }, admin)).orderCompleted).toBe(true);
    await ship(order.id, 0);
    await setOutsource(inHouse, true);

    expect((await getOrderDetail(order.id, admin))?.uncoveredOutsourceItems).toEqual([]);
    expect((await getAdminOrderByOrderNo(admin, order.orderNo))?.capabilities.ship).toBe(true);
    await ship(order.id, 1);
    expect((await db.orderShipment.findMany({ where: { orderId: order.id } })).map((row) => row.status)).toEqual(['SHIPPED', 'SHIPPED']);
  });

  it('投产后修改标记不改变本版本的厂内任务和履约去向', async () => {
    const [copper, inHouse] = [await craft(true), await craft(false)];
    const order = await releasedOrder([copper.id, inHouse.id]);
    const before = (await currentDispatchTargets(db, order.id)).targets.map((target) => target.craftId);
    expect(before).toEqual([inHouse.id]);
    await setOutsource(copper, false);
    await setOutsource(inHouse, true);
    expect((await currentDispatchTargets(db, order.id)).targets.map((target) => target.craftId)).toEqual(before);
    expect((await readProductionRouting(db, [order.id])).get(order.id)?.kind).toBe('ASSIGN');
    const reporter = { role: 'WORKER' as const, isActive: true, workerType: 'MACHINE' as const, machineType: 'GLUE' as const };
    await db.craft.update({ where: { id: inHouse.id }, data: { defaultWorkerType: 'MACHINE', defaultMachineType: 'GLUE' } });
    expect(await progressCraftIdsForReporter(db, reporter)).toContain(inHouse.id);
    const replay = await db.$transaction((tx) => activateProductionOperationsInTx(tx, order.id, admin, new Date(), { targetStatus: 'RELEASED' }));
    expect(replay.idempotentReplay).toBe(true);
  });

  it('生产版本更新时按当时的工艺标记重新固定外协范围', async () => {
    const [copper, ice] = [await craft(true), await craft(true)];
    const order = await releasedOrder([copper.id, ice.id]);
    const first = await outsource(order.id, order.items[0].id);
    await setOutsource(ice, false);
    await db.$transaction(async (tx) => {
      await tx.order.update({ where: { id: order.id }, data: { workOrderVersion: 2 } });
      await activateProductionOperationsInTx(tx, order.id, admin, new Date(), { targetStatus: 'RELEASED', allowVersionRematerialization: true });
    });
    expect(await db.productionProgressStep.findMany({ where: { orderId: order.id, workOrderVersion: 2 }, select: { craftId: true } })).toEqual([{ craftId: ice.id }]);
    await setOutsource(ice, true);
    await db.productionProgressStep.updateMany({ where: { orderId: order.id, workOrderVersion: 2 }, data: { status: 'COMPLETED' } });
    expect((await markOutsourceReceived(first.id, { actualDate: null }, admin)).orderCompleted).toBe(true);
  });

  it('没有固定范围的历史工单按当前工艺标记判断', async () => {
    const [copper, ice] = [await craft(true), await craft(true)];
    const order = await releasedOrder([copper.id, ice.id]);
    await db.order.update({ where: { id: order.id }, data: { outsourceCraftIds: [], outsourceScopeVersion: null } });
    const first = await outsource(order.id, order.items[0].id);
    expect((await markOutsourceReceived(first.id, { actualDate: null }, admin)).pendingOutsourceItems?.map((item) => item.sequence)).toEqual([2]);
    await setOutsource(ice, false);
    const completed = await db.$transaction((tx) => maybeCompleteProductionOrder(tx as unknown as ProductionCompletionTx, order.id, admin.id, new Date()));
    expect(completed.completed).toBe(true);
  });
});

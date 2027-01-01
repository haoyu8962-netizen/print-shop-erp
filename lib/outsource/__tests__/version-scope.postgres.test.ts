import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { db } from '@/lib/db';
import { updateCraft } from '@/lib/craft';
import { createOutsourceOrder, markOutsourceReceived } from '@/lib/outsource';
import { getOrderDetail } from '@/lib/order';
import { getAdminOrderByOrderNo } from '@/lib/order/admin-workspace';
import { createOrderChangeRequest, previewOrderChangeRequestPricing, reviewOrderChangeRequest } from '@/lib/order/change-request';
import { registerShipment } from '@/lib/order/shipment-registration';
import { maybeCompleteProductionOrder, type ProductionCompletionTx } from '@/lib/production-completion';
import { registerProductionCompletion } from '@/lib/production/completion-registration';
import { publishProductionDispatch } from '@/lib/production/dispatch';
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

/** 专版三色平烫属于计件工序，不生成进度步骤。 */
const FOIL_ITEM = { craft: 'FULL' as const, pricingRoute: 'CUSTOM_SINGLE_FLAT_FOIL' as const, foilTechnique: 'FLAT' as const, frontFoilColors: ['亚金', '亮金', '玫瑰金'] };

/** 两款各 1,000 个、不包装；免费重做单发货时没有对客物流费用行。 */
async function releasedOrder(craftIds: readonly [string, string], addresses = 1, foilCraftId?: string) {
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
        ...(craftId === foilCraftId ? FOIL_ITEM : {}),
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
  await updateCraft(row.id, { name: row.name, isOutsource, ...(isOutsource ? {} : { machineTypes: ['WINDMILL' as const] }), sortOrder: 1 });
}

async function ship(orderId: string, index: number) {
  const order = await db.order.findUniqueOrThrow({ where: { id: orderId }, include: { shipments: { orderBy: { sequence: 'asc' } } } });
  const shipment = order.shipments[index];
  return registerShipment({ orderId, shipmentId: shipment.id, expectedVersion: shipment.registrationVersion, expectedRevision: order.revision, expectedEditVersion: order.editVersion,
    expectedWorkOrderVersion: order.workOrderVersion, expectedPriceRevision: order.priceRevision, idempotencyKey: randomUUID(), trackingNo: `ZT${index}${randomUUID().slice(0, 8)}`,
    carrierCode: 'ZTO', carrierName: '', confirm: true }, admin);
}

/** 销售只申请改交期，管理员预览后批准。 */
async function approveDueDateChange(orderId: string, promisedDate = '2027-03-04') {
  const order = await db.order.findUniqueOrThrow({ where: { id: orderId } });
  const request = await createOrderChangeRequest({ orderId, expectedRevision: order.revision, expectedWorkOrderVersion: order.workOrderVersion, type: 'MODIFY', modifyKind: 'OTHER',
    reason: '交期协商', items: [], promisedDate: new Date(promisedDate) }, { id: order.submitterId, role: 'SALES' });
  const quote = await previewOrderChangeRequestPricing(request.id, admin);
  await reviewOrderChangeRequest({ requestId: request.id, decision: 'APPROVE', reviewRemark: '同意调整交期', expectedPriceRevision: quote.priceRevision,
    expectedProductionFactsToken: quote.productionFactsToken, pendingChargeResolutions: [] }, admin);
  const after = await db.order.findUniqueOrThrow({ where: { id: orderId } });
  expect(after.workOrderVersion).toBe(order.workOrderVersion + 1);
  return after;
}

/** 为当前版本的每项厂内任务安排师傅并登记完成。 */
async function finishInHouseWork(orderId: string, workerId: string) {
  const { order, targets } = await currentDispatchTargets(db, orderId);
  await publishProductionDispatch({ requestKey: randomUUID(), orders: [{ id: orderId, revision: order.revision, version: order.workOrderVersion,
    assignments: Object.fromEntries(targets.map((target) => [target.key, workerId])) }] }, admin);
  for (const job of await db.productionJob.findMany({ where: { orderId, workOrderVersion: order.workOrderVersion } })) {
    await registerProductionCompletion({ jobId: job.id, revision: job.revision, quantity: '1000', mode: 'COMPLETE', reason: '' }, { id: workerId, role: 'WORKER' });
  }
}

async function machineWorker(machineType: 'WINDMILL' | 'GLUE') {
  const id = `worker_${randomUUID()}`;
  await db.user.create({ data: { id, username: id, password: 'not-a-login-hash', displayName: '范围师傅', role: 'WORKER', workerType: 'MACHINE', machineType } });
  return id;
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
    expect(received.pendingOutsourceItems).toEqual([{ id: order.items[1].id, sequence: 2, fig: null, name: '范围款2' }]);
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

  it('生产途中修改标记后批准改交期，新版本沿用原来的外协和厂内归属', async () => {
    const [copper, inHouse] = [await craft(true), await craft(false)];
    const order = await releasedOrder([copper.id, inHouse.id]);
    const only = await outsource(order.id, order.items[0].id);
    await setOutsource(copper, false);
    await setOutsource(inHouse, true);

    expect(await approveDueDateChange(order.id)).toMatchObject({ status: 'RELEASED', requiresOutsource: true, outsourceCraftIds: [copper.id], outsourceScopeVersion: 2 });
    expect(await db.productionProgressStep.findMany({ where: { orderId: order.id, workOrderVersion: 2 }, select: { craftId: true } })).toEqual([{ craftId: inHouse.id }]);
    await db.productionProgressStep.updateMany({ where: { orderId: order.id, workOrderVersion: 2 }, data: { status: 'COMPLETED' } });
    expect((await markOutsourceReceived(only.id, { actualDate: null }, admin)).orderCompleted).toBe(true);
  });

  it('首票发出后把厂内烫金改为外协，批准改交期后末票仍可发货', async () => {
    const copper = await craft(true);
    const foil = await db.craft.findUniqueOrThrow({ where: { code: 'FLAT_FOIL_TRIPLE' } });
    const order = await releasedOrder([copper.id, foil.id], 2, foil.id);
    await finishInHouseWork(order.id, await machineWorker('WINDMILL'));
    const only = await outsource(order.id, order.items[0].id);
    expect((await markOutsourceReceived(only.id, { actualDate: null }, admin)).orderCompleted).toBe(true);
    await ship(order.id, 0);
    const completed = await db.order.findUniqueOrThrow({ where: { id: order.id } });
    await updateCraft(foil.id, { name: foil.name, isOutsource: true, sortOrder: foil.sortOrder });
    try {
      expect(await approveDueDateChange(order.id)).toMatchObject({ status: 'PACKING', completedAt: completed.completedAt, outsourceCraftIds: [copper.id], outsourceScopeVersion: 2 });
      expect((await getOrderDetail(order.id, admin))?.uncoveredOutsourceItems).toEqual([]);
      await ship(order.id, 1);
      expect((await db.orderShipment.findMany({ where: { orderId: order.id } })).map((row) => row.status)).toEqual(['SHIPPED', 'SHIPPED']);
    } finally {
      await updateCraft(foil.id, { name: foil.name, isOutsource: foil.isOutsource, sortOrder: foil.sortOrder });
    }
  });

  it('外协全部回货后取消标记，连续批准改交期仍保持待发货且不新增厂内任务', async () => {
    const [copper, ice] = [await craft(true), await craft(true)];
    const order = await releasedOrder([copper.id, ice.id]);
    for (const item of order.items) await markOutsourceReceived((await outsource(order.id, item.id)).id, { actualDate: null }, admin);
    const completed = await db.order.findUniqueOrThrow({ where: { id: order.id } });
    expect(completed).toMatchObject({ status: 'PACKING', completedAt: expect.any(Date) });
    await setOutsource(copper, false);
    await setOutsource(ice, false);

    for (const [version, promisedDate] of [[2, '2027-03-04'], [3, '2027-03-05']] as const) {
      expect(await approveDueDateChange(order.id, promisedDate)).toMatchObject({ status: 'PACKING', completedAt: completed.completedAt, requiresOutsource: true, outsourceCraftIds: [copper.id, ice.id].sort(), outsourceScopeVersion: version });
    }
    expect(await db.productionProgressStep.count({ where: { orderId: order.id } })).toBe(0);
    await ship(order.id, 0);
    expect((await db.orderShipment.findFirstOrThrow({ where: { orderId: order.id } })).status).toBe('SHIPPED');
  });

  it('厂内进度已登记后改为外协，批准改交期时进度照常承接', async () => {
    const [copper, inHouse] = [await craft(true), await craft(false)];
    await db.craft.update({ where: { id: inHouse.id }, data: { defaultWorkerType: 'MACHINE', defaultMachineType: 'GLUE' } });
    const order = await releasedOrder([copper.id, inHouse.id]);
    await finishInHouseWork(order.id, await machineWorker('GLUE'));
    const only = await outsource(order.id, order.items[0].id);
    await setOutsource(inHouse, true);

    expect(await approveDueDateChange(order.id)).toMatchObject({ outsourceCraftIds: [copper.id], outsourceScopeVersion: 2 });
    expect(await db.productionProgressStep.findMany({ where: { orderId: order.id, workOrderVersion: 2 }, select: { craftId: true, status: true } })).toEqual([{ craftId: inHouse.id, status: 'COMPLETED' }]);
    expect((await markOutsourceReceived(only.id, { actualDate: null }, admin)).orderCompleted).toBe(true);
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

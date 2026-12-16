import { randomUUID } from 'node:crypto';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { OrderStatus, Role } from '@/generated/prisma/enums';
import { db } from '@/lib/db';
import { setOrderSfCollect } from '@/lib/order';
import { publishProductionDispatch } from '@/lib/production/dispatch';
import { currentDispatchTargets } from '@/lib/production/dispatch-targets';
import { addOrderShipment } from '../add-shipment';
import type { AddOrderShipmentInput } from '../add-shipment-schema';
import { feeEditorCommand } from '../admin-fee-draft';
import { getAdminOrderInlineOperations } from '../admin-inline-operations';
import { loadAdminOrderWorkspace } from '../admin-workspace';
import { parseAdminOrderWorkspaceQuery, type AdminOrderQueue, type AdminOrderSignal } from '../admin-workspace-query';
import { createOrderChangeRequest } from '../change-request';
import { finalizeFulfillmentPricing, previewFulfillmentPricing } from '../fulfillment-pricing';
import { finalizeOrderPricing, previewOrderPricingReview } from '../pricing-review';
import { createExternalDraft, createFixtureUser, createSampleShipmentDraft, disposableDatabase, submitWithLatestQuote, type FixtureActor } from './fixtures/external-order';

vi.mock('server-only', () => ({}));
vi.mock('@/lib/notification/dispatch', () => ({ dispatchNotification: vi.fn(), enqueueNotificationInTransaction: vi.fn() }));

const postgres = disposableDatabase ? describe : describe.skip;
const prefix = `pending_pricing_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
let admin: FixtureActor;
let worker: FixtureActor;
let sales: FixtureActor;

beforeAll(async () => {
  if (!disposableDatabase) return;
  admin = await createFixtureUser(`${prefix}_admin`, Role.ADMIN, '待核价管理员');
  worker = await createFixtureUser(`${prefix}_worker`, Role.WORKER, '待核价师傅');
});

// 每个用例使用自己的销售账号，队列和计数只统计本用例的工单。
beforeEach(async () => {
  if (disposableDatabase) sales = await createFixtureUser(`${prefix}_${randomUUID().slice(0, 8)}`, Role.SALES, '待核价销售');
});

const readOrder = (orderId: string) => db.order.findUniqueOrThrow({ where: { id: orderId }, include: { items: true, shipments: { orderBy: { sequence: 'asc' } } } });

async function packedSample() {
  const orderId = await createSampleShipmentDraft(sales);
  await submitWithLatestQuote(orderId, sales);
  expect((await readOrder(orderId)).status).toBe('PACKING');
  return orderId;
}

async function releasedOrder() {
  const orderId = await createExternalDraft(sales, { quantity: 1000, unitsPerBag: 10 });
  await submitWithLatestQuote(orderId, sales);
  const order = await readOrder(orderId);
  const { targets } = await currentDispatchTargets(db, orderId);
  await publishProductionDispatch({ requestKey: randomUUID(), orders: [{ id: orderId, revision: order.revision, version: order.workOrderVersion,
    assignments: Object.fromEntries(targets.map((target) => [target.key, worker.id])) }] }, admin);
  return orderId;
}

async function guardOf(orderId: string) {
  const order = await readOrder(orderId);
  return { expectedOrderRevision: order.revision, expectedEditVersion: order.editVersion, expectedWorkOrderVersion: order.workOrderVersion,
    expectedPriceRevision: order.priceRevision, idempotencyKey: randomUUID() };
}

const switchToSfCollect = async (orderId: string) => setOrderSfCollect(orderId, true, sales, [], await guardOf(orderId));

async function splitHalf(orderId: string) {
  const order = await readOrder(orderId);
  const input: AddOrderShipmentInput = { orderId, sourceShipmentId: order.shipments[0]!.id,
    expectedRevision: order.revision, expectedEditVersion: order.editVersion, expectedWorkOrderVersion: order.workOrderVersion, expectedPriceRevision: order.priceRevision,
    receiverName: '分货收件人', receiverPhone: '13900139000', receiverAddress: '广东省广州市测试路2号', destinationProvince: '广东',
    lines: [{ orderItemId: order.items[0]!.id, quantity: order.items[0]!.quantity / 2 }] };
  const preview = (await addOrderShipment(input, admin, 'preview'))!;
  await addOrderShipment({ ...input, previewToken: preview.token }, admin, 'save');
}

async function workspace(queue: AdminOrderQueue, signal?: AdminOrderSignal) {
  const { query } = parseAdminOrderWorkspaceQuery({ queue, submitterId: sales.id, ...(signal ? { signal } : {}) });
  return loadAdminOrderWorkspace(admin, query);
}

/** 工单出现在哪些队列；同时核对每个入口的计数与实际查到的行数一致。 */
async function membership(orderId: string) {
  const entries = [['todo'], ['production'], ['shipped'], ['done'], ['all', 'pending-pricing'], ['all', 'pending-change'], ['todo', 'pending-pricing']] as const;
  const found: string[] = [];
  for (const [queue, signal] of entries) {
    const page = await workspace(queue, signal);
    expect(page.total).toBe(page.rows.length);
    expect(signal ? page.counts.signals[signal] : page.counts.queues[queue]).toBe(page.rows.length);
    if (page.rows.some((row) => row.id === orderId)) found.push(signal ? `${queue}/${signal}` : queue);
  }
  return found;
}

/** 工作台为这张工单给出的核价入口。 */
async function pricingEntry(orderId: string) {
  const { rows } = await workspace('all');
  return (await getAdminOrderInlineOperations(admin, rows.find((row) => row.id === orderId)!))!.pricing;
}

/** 管理员在“编辑全部收费”中按参考价保存。 */
async function saveAllFees(orderId: string) {
  const review = await previewOrderPricingReview(orderId, admin, new Date(), true);
  await finalizeOrderPricing(feeEditorCommand(review, {}, '核对新增地址费用'), admin);
}

postgres.sequential('待核价工单按价格变动来源给出核价入口 · 真实数据库', { timeout: 60_000 }, () => {
  it('已下发的工单添加地址后进入编辑全部收费，保存后不再待核价', async () => {
    const orderId = await releasedOrder();
    expect(await pricingEntry(orderId)).toBeNull();
    await splitHalf(orderId);
    expect(await pricingEntry(orderId)).toBe('fees');
    await expect(previewFulfillmentPricing({ orderId, isSfCollect: false }, admin)).rejects.toThrow('请在“编辑全部收费”中核对并保存');
    await saveAllFees(orderId);
    expect((await readOrder(orderId)).pricingStatus).toBe('ADMIN_CONFIRMED');
    expect(await pricingEntry(orderId)).toBeNull();
  });

  it('只改过配送方式时进入物流费用确认；核价前又添加地址的，改为编辑全部收费', async () => {
    const orderId = await releasedOrder();
    await switchToSfCollect(orderId);
    expect(await pricingEntry(orderId)).toBe('fulfillment');
    await splitHalf(orderId);
    expect(await pricingEntry(orderId)).toBe('fees');
    await saveAllFees(orderId);
    // 全部收费核对后再改配送方式，前面已处理的新增地址不影响入口。
    await setOrderSfCollect(orderId, false, sales, [], await guardOf(orderId));
    expect(await pricingEntry(orderId)).toBe('fulfillment');
  });
});

// 建单、提交、下发与费用变更都走真实事务，单独放宽时限。
postgres.sequential('生产期间费用待核价的工单进入待办 · 真实数据库', { timeout: 60_000 }, () => {
  it.each([
    ['打包中的寄样单改为到付', packedSample, switchToSfCollect],
    ['已下发的工单改为到付', releasedOrder, switchToSfCollect],
    ['已下发的工单添加地址', releasedOrder, splitHalf],
  ] as const)('%s后进入待办和待核价，金额显示待核价，不计入合计', async (_name, create, change) => {
    const orderId = await create();
    expect(await membership(orderId)).toEqual(['production']);
    const confirmed = await workspace('all');
    expect(confirmed.rows[0]!.fee.source).toBe('CONFIRMED');

    await change(orderId);
    expect((await readOrder(orderId)).pricingStatus).toBe('PENDING_ADMIN_CONFIRMATION');
    expect(await membership(orderId)).toEqual(['todo', 'production', 'all/pending-pricing', 'todo/pending-pricing']);
    const { rows: [row], summary } = await workspace('todo');
    expect(row).toMatchObject({ fee: { amount: null, source: 'PENDING', estimated: false }, statusSummary: '费用有变化，待管理员核价' });
    expect(row!.capabilities.ship).toBe(false);
    expect(summary).toMatchObject({ orderCount: 1, effectiveFee: '0.00', manualPricingCount: 1, incompleteFeeExcludedCount: 0, legacyFeeExcludedCount: 0 });
  });

  it('管理员确认物流费用后离开待办，金额恢复为确认金额', async () => {
    const orderId = await packedSample();
    await switchToSfCollect(orderId);
    const command = { orderId, isSfCollect: true };
    const { previewToken } = await previewFulfillmentPricing(command, admin);
    await finalizeFulfillmentPricing({ ...command, ...await guardOf(orderId), previewToken }, admin);
    expect(await membership(orderId)).toEqual(['production']);
    const { rows: [row], summary } = await workspace('all');
    expect(row!.fee).toMatchObject({ source: 'CONFIRMED', amount: summary.effectiveFee });
  });

  it('另有待审核申请时先处理申请，只计一次待办，金额仍不显示原报价', async () => {
    const orderId = await releasedOrder();
    await switchToSfCollect(orderId);
    const order = await readOrder(orderId);
    await createOrderChangeRequest({ orderId, expectedRevision: order.revision, expectedWorkOrderVersion: order.workOrderVersion, type: 'CANCEL', reason: '客户不再需要', items: [] }, sales);
    expect(await membership(orderId)).toEqual(['todo', 'all/pending-change']);
    const { rows: [row], summary } = await workspace('todo');
    expect(row!.fee.amount).toBeNull();
    expect(summary).toMatchObject({ effectiveFee: '0.00', manualPricingCount: 0, incompleteFeeExcludedCount: 1 });
  });

  it('各状态的待办计数都与列表一致，已结束的工单不进入待核价', async () => {
    const orderId = await releasedOrder();
    await switchToSfCollect(orderId);
    const pending: string[] = [];
    // 已结算和已取消的工单必有结算金额，数据库不允许只改状态。
    for (const status of Object.values(OrderStatus).filter((value) => value !== 'SETTLED' && value !== 'CANCELLED')) {
      await db.order.update({ where: { id: orderId }, data: { status } });
      if ((await membership(orderId)).includes('all/pending-pricing')) pending.push(status);
    }
    expect(pending.toSorted()).toEqual(['COMPLETED', 'CONFIRMED', 'FOILING', 'IN_PRODUCTION', 'ON_HOLD', 'PACKING', 'RELEASED', 'SCHEDULING', 'SHIPPED']);
  });
});

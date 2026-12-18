import { randomUUID } from 'node:crypto';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Role } from '@/generated/prisma/enums';
import { db } from '@/lib/db';
import { shipOrder } from '@/lib/order';
import { holdFactoryOrder, resumeFactoryOrder } from '../admin-workflow';
import { createOrderChangeRequest, previewOrderChangeRequestPricing, reviewOrderChangeRequest } from '../change-request';
import { createFixtureUser, createSampleShipmentDraft, disposableDatabase, submitWithLatestQuote, type FixtureActor } from './fixtures/external-order';

vi.mock('server-only', () => ({}));
vi.mock('@/lib/notification/dispatch', () => ({ dispatchNotification: vi.fn(), enqueueNotificationInTransaction: vi.fn() }));

const postgres = disposableDatabase ? describe : describe.skip;
const prefix = `sample_due_${randomUUID().replaceAll('-', '').slice(0, 16)}`;

postgres.sequential('寄样工单只改交期 · 真实数据库', { timeout: 30_000 }, () => {
  let admin: FixtureActor;
  let sales: FixtureActor;

  beforeAll(async () => {
    admin = await createFixtureUser(`${prefix}_admin`, Role.ADMIN, '寄样交期管理员');
    sales = await createFixtureUser(`${prefix}_sales`, Role.SALES, '寄样交期销售');
  });
  // 完工通知只有在持久任务模式下才写入任务表。
  beforeEach(() => {
    vi.stubEnv('BACKGROUND_JOBS_MODE', 'durable');
    return () => vi.unstubAllEnvs();
  });

  async function readySample() {
    const orderId = await createSampleShipmentDraft(sales);
    await submitWithLatestQuote(orderId, sales);
    return orderId;
  }
  async function facts(orderId: string) {
    const order = await db.order.findUniqueOrThrow({ where: { id: orderId }, include: {
      logs: { select: { action: true } }, printJobs: { select: { workOrderVersion: true, state: true } },
      _count: { select: { productionOperations: true, productionProgressSteps: true } },
    } });
    return {
      status: order.status, version: order.workOrderVersion, promisedDate: order.promisedDate?.toISOString().slice(0, 10) ?? null,
      total: order.totalAmount.toFixed(2), priceRevision: order.priceRevision, completedAt: order.completedAt,
      productionRows: order._count.productionOperations + order._count.productionProgressSteps,
      completedLogs: order.logs.filter((log) => log.action === 'PRODUCTION_COMPLETED').length,
      completedJobs: await db.backgroundJob.count({ where: { dedupeKey: { startsWith: `notification:ORDER_COMPLETED:${orderId}` } } }),
    };
  }
  async function requestDueDate(orderId: string, promisedDate: string) {
    const order = await db.order.findUniqueOrThrow({ where: { id: orderId } });
    return (await createOrderChangeRequest({ orderId, expectedRevision: order.revision, expectedWorkOrderVersion: order.workOrderVersion,
      type: 'MODIFY', modifyKind: 'DUE_DATE', reason: '客户调整收样日期', items: [], promisedDate: new Date(`${promisedDate}T00:00:00.000Z`) }, sales)).id;
  }
  async function approve(requestId: string) {
    const preview = await previewOrderChangeRequestPricing(requestId, admin);
    await reviewOrderChangeRequest({ requestId, decision: 'APPROVE', reviewRemark: null, expectedPriceRevision: preview.priceRevision,
      expectedQuoteToken: preview.quoteToken ?? undefined, expectedProductionFactsToken: preview.productionFactsToken, pendingChargeResolutions: [] }, admin);
    return preview;
  }
  const hold = (orderId: string) => holdFactoryOrder({ orderId, reasonCode: 'PRICE_PENDING', reasonNote: '等客户确认', affectedFigs: [], idempotencyKey: randomUUID() }, admin);
  const resume = async (orderId: string) => resumeFactoryOrder({ orderId, idempotencyKey: randomUUID(), recoveryEvidence: { PRICE_PENDING: '客户已确认' },
    holdDecisionId: (await db.orderWorkflowDecision.findFirstOrThrow({ where: { orderId, action: 'HOLD' }, orderBy: { createdAt: 'desc' } })).id }, admin);
  async function ship(orderId: string) {
    const order = await db.order.findUniqueOrThrow({ where: { id: orderId }, include: { shipments: true } });
    const trackingNo = `YT${randomUUID().slice(0, 12)}`;
    return shipOrder(orderId, admin, {
      expectedRevision: order.revision, expectedEditVersion: order.editVersion, expectedWorkOrderVersion: order.workOrderVersion, expectedPriceRevision: order.priceRevision,
      idempotencyKey: randomUUID(), trackingNo, shipments: order.shipments.map((shipment) => ({ shipmentId: shipment.id, trackingNo, weightKg: null })),
    });
  }

  it('申请后暂停的寄样工单可以批准交期，保持暂停和原核价', async () => {
    const orderId = await readySample();
    const before = await facts(orderId);
    expect(before).toMatchObject({ status: 'PACKING', version: 1, completedAt: null, completedJobs: 0 });
    const requestId = await requestDueDate(orderId, '2027-02-02');
    await hold(orderId);
    const preview = await approve(requestId);
    expect(preview.newTotal).toBe(before.total);
    const held = { ...before, status: 'ON_HOLD', version: 2, promisedDate: '2027-02-02' };
    expect(await facts(orderId)).toEqual(held);
    expect(await db.orderChangeRequest.findUniqueOrThrow({ where: { id: requestId } })).toMatchObject({ status: 'APPROVED', workOrderVersionAfter: 2 });
    expect(await db.orderPrintJob.count({ where: { orderId, workOrderVersion: 2 } })).toBe(1);

    expect((await resume(orderId)).status).toBe('PACKING');
    expect(await facts(orderId)).toEqual({ ...held, status: 'PACKING' });
  });

  it('多次只改交期都不产生完工记录和完工通知', async () => {
    const orderId = await readySample();
    const before = await facts(orderId);
    for (const [index, date] of ['2027-02-02', '2027-02-05'].entries()) {
      await approve(await requestDueDate(orderId, date));
      expect(await facts(orderId)).toEqual({ ...before, version: index + 2, promisedDate: date });
    }
    await ship(orderId);
    expect(await facts(orderId)).toMatchObject({ status: 'SHIPPED', completedAt: null, completedLogs: 0, completedJobs: 0 });
  });

  it('暂停后直接恢复寄样工单，不产生完工记录', async () => {
    const orderId = await readySample();
    const before = await facts(orderId);
    await hold(orderId);
    await resume(orderId);
    expect(await facts(orderId)).toEqual(before);
  });
});

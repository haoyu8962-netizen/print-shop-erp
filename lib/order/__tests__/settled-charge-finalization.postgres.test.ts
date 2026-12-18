import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { Role } from '@/generated/prisma/enums';
import { generateAgentMonthlyBillsForPeriod } from '@/lib/agent-monthly-billing/generation';
import { db } from '@/lib/db';
import { shipOrder } from '@/lib/order';
import { publishProductionDispatch } from '@/lib/production/dispatch';
import { currentDispatchTargets } from '@/lib/production/dispatch-targets';
import { adminFeeRows, feeEditorCommand } from '../admin-fee-draft';
import { isTrustedAdminChargePricingSnapshot } from '../admin-pricing-snapshot';
import { settleFactoryOrder } from '../admin-workflow';
import { getAdminOrderByOrderNo } from '../admin-workspace';
import { saveOrderManualCharge } from '../commercial-details';
import { finalizeOrderPricing, previewOrderPricingReview } from '../pricing-review';
import { getSalesOrderDetailById } from '../sales-detail-query';
import { getSalesOrderByOrderNo } from '../sales-list-query';
import { registerShipment } from '../shipment-registration';
import { confirmProofTotal, createExternalDraft, createFixtureUser, disposableDatabase, submitWithLatestQuote, type FixtureActor } from './fixtures/external-order';

vi.mock('server-only', () => ({}));
vi.mock('@/lib/notification/dispatch', () => ({ dispatchNotification: vi.fn(), enqueueNotificationInTransaction: vi.fn() }));

const postgres = disposableDatabase ? describe : describe.skip;
const prefix = `charge_final_${randomUUID().replaceAll('-', '').slice(0, 12)}`;

postgres.sequential('已核定收费随发货和结算定稿 · 真实数据库', { timeout: 60_000 }, () => {
  let admin: FixtureActor;
  let sales: FixtureActor;
  let worker: FixtureActor;

  beforeAll(async () => {
    admin = await createFixtureUser(`${prefix}_admin`, Role.ADMIN, '收费定稿管理员');
    sales = await createFixtureUser(`${prefix}_sales`, Role.SALES, '收费定稿销售');
    worker = await createFixtureUser(`${prefix}_worker`, Role.WORKER, '收费定稿师傅');
  });

  async function assign(orderId: string) {
    const order = await db.order.findUniqueOrThrow({ where: { id: orderId } });
    const { targets } = await currentDispatchTargets(db, orderId);
    await publishProductionDispatch({ requestKey: randomUUID(), orders: [{ id: orderId, revision: order.revision, version: order.workOrderVersion,
      assignments: Object.fromEntries(targets.map((target) => [target.key, worker.id])) }] }, admin);
  }
  /** 已按整单 99 元核价并派工的打样。 */
  async function pricedProof() {
    const orderId = await createExternalDraft(sales, { purpose: 'PROOF', quantity: 1000, unitsPerBag: 1 });
    await submitWithLatestQuote(orderId, sales);
    await confirmProofTotal(orderId, admin, '99.00');
    await assign(orderId);
    return orderId;
  }
  const readOrder = (orderId: string) => db.order.findUniqueOrThrow({ where: { id: orderId },
    include: { shipments: true, customerCharges: { include: { category: { select: { code: true } } }, orderBy: { businessKey: 'asc' } } } });
  /** 登记唯一地址发货；工单随之完工、发货并结算。 */
  async function register(orderId: string) {
    const order = await readOrder(orderId);
    const shipment = order.shipments[0]!;
    await registerShipment({ orderId, shipmentId: shipment.id, expectedVersion: shipment.registrationVersion, expectedRevision: order.revision, expectedEditVersion: order.editVersion,
      expectedWorkOrderVersion: order.workOrderVersion, expectedPriceRevision: order.priceRevision, idempotencyKey: randomUUID(),
      trackingNo: 'ZT-FINAL-1', carrierCode: order.isSfCollect ? 'SF' : 'ZTO', carrierName: '', confirm: true }, admin);
  }
  /** 只发货，不结算。 */
  async function ship(orderId: string) {
    const order = await readOrder(orderId);
    await shipOrder(orderId, admin, { expectedRevision: order.revision, expectedEditVersion: order.editVersion, expectedWorkOrderVersion: order.workOrderVersion, expectedPriceRevision: order.priceRevision,
      idempotencyKey: randomUUID(), trackingNo: 'ZT-FINAL-2', shipments: order.shipments.map((shipment) => ({ shipmentId: shipment.id, trackingNo: 'ZT-FINAL-2' })) });
  }
  async function settle(orderId: string) {
    const order = await readOrder(orderId);
    return settleFactoryOrder({ orderId, expectedRevision: order.revision, expectedWorkOrderVersion: order.workOrderVersion }, admin);
  }
  async function estimates(orderId: string) {
    const { orderNo } = await readOrder(orderId);
    const [detail, listed, workspace] = [await getSalesOrderDetailById(sales, orderId), await getSalesOrderByOrderNo(sales, orderNo), await getAdminOrderByOrderNo(admin, orderNo)];
    return { detail: detail!.feeLines.map((line) => [line.amount, line.estimated]), list: listed!.feeLines.map((line) => [line.amount, line.estimated]), admin: workspace!.fee.estimated };
  }

  it('打样核定 99 元，发货结算后收费定稿并保留核定依据，销售详情、列表、月账一致', async () => {
    const orderId = await pricedProof();
    expect((await readOrder(orderId)).customerCharges.map((row) => row.status)).toEqual(['ESTIMATED']);
    await register(orderId);

    const order = await readOrder(orderId);
    expect({ status: order.status, settled: order.settledFee?.toFixed(2) }).toEqual({ status: 'SETTLED', settled: '99.00' });
    const charge = order.customerCharges[0]!;
    expect({ key: charge.businessKey, status: charge.status, amount: charge.amount?.toFixed(2), reason: charge.overrideReason, by: charge.finalizedById })
      .toEqual({ key: 'ORDER:PROOF:TOTAL', status: 'FINAL', amount: '99.00', reason: '打样整单价', by: admin.id });
    expect(charge.finalizedAt).not.toBeNull();
    expect(isTrustedAdminChargePricingSnapshot(charge.pricingSnapshot, charge)).toBe(true);
    const revision = await db.orderPricingRevision.findFirstOrThrow({ where: { orderId, source: 'SHIPMENT_CHARGES_FINALIZED' } });
    expect((revision.snapshot as { customerCharges: unknown }).customerCharges).toMatchObject([{ businessKey: 'ORDER:PROOF:TOTAL', status: 'FINAL' }]);
    expect(await estimates(orderId)).toEqual({ detail: [['99.00', false]], list: [['99.00', false]], admin: false });

    const period = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit' }).format(order.settledAt!);
    await generateAgentMonthlyBillsForPeriod(period, admin, { now: new Date(order.settledAt!.getTime() + 40 * 86_400_000) });
    expect((await db.agentMonthlyBillItem.findUniqueOrThrow({ where: { orderId } })).settledFeeSnapshot.toFixed(2)).toBe('99.00');
  });

  it('打样已发货、尚未结算时不再标为估价', async () => {
    const orderId = await pricedProof();
    await ship(orderId);
    const order = await readOrder(orderId);
    expect({ status: order.status, confirmed: order.confirmedFee?.toFixed(2), settled: order.settledFee }).toEqual({ status: 'SHIPPED', confirmed: '99.00', settled: null });
    expect(order.customerCharges.map((row) => row.status)).toEqual(['FINAL']);
    expect(await estimates(orderId)).toEqual({ detail: [['99.00', false]], list: [['99.00', false]], admin: false });
  });

  it('发货时仍为预估的打样，单独结算时定稿；重复结算不改动', async () => {
    const orderId = await pricedProof();
    const [before] = (await readOrder(orderId)).customerCharges;
    await ship(orderId);
    // 还原为此前发货留下的状态：收费行仍是核价时保存的预估。
    await db.orderCustomerCharge.update({ where: { id: before!.id }, data: { status: 'ESTIMATED', pricingSnapshot: before!.pricingSnapshot!, finalizedById: null, finalizedAt: null } });
    await settle(orderId);
    const settled = (await readOrder(orderId)).customerCharges[0]!;
    expect({ status: settled.status, amount: settled.amount?.toFixed(2), reason: settled.overrideReason, by: settled.finalizedById }).toEqual({ status: 'FINAL', amount: '99.00', reason: '打样整单价', by: admin.id });
    expect((await settle(orderId)).idempotentReplay).toBe(true);
    expect((await readOrder(orderId)).customerCharges[0]).toEqual(settled);
  });

  it('普通单发货前用全部收费编辑改过的附加费用，发货后同样定稿，金额不变', async () => {
    const orderId = await createExternalDraft(sales, { quantity: 1000, unitsPerBag: 10, isSfCollect: true });
    await submitWithLatestQuote(orderId, sales);
    const { priceRevision } = await readOrder(orderId);
    await saveOrderManualCharge({ orderId, chargeId: null, expectedPriceRevision: priceRevision, categoryCode: 'OTHER_PACKAGING_FEE', description: '加固打包费', amount: '30.00', reason: '客户要求加固', approvalReference: null }, admin);
    const review = await previewOrderPricingReview(orderId, admin, new Date(), true);
    const field = adminFeeRows(review).find((row) => row.label.startsWith('加固打包费'))!.fields[0]!;
    await finalizeOrderPricing(feeEditorCommand(review, { [field.key]: '55.00' }, '重新核定加固费用'), admin);
    await assign(orderId);
    const confirmed = await readOrder(orderId);
    expect(confirmed.customerCharges.find((row) => row.description === '加固打包费')).toMatchObject({ status: 'ESTIMATED' });

    await register(orderId);
    const order = await readOrder(orderId);
    const charge = order.customerCharges.find((row) => row.description === '加固打包费')!;
    expect({ status: charge.status, amount: charge.amount?.toFixed(2), reason: charge.overrideReason }).toEqual({ status: 'FINAL', amount: '55.00', reason: '重新核定加固费用' });
    expect(order.customerCharges.filter((row) => row.status === 'ESTIMATED')).toEqual([]);
    expect(order.settledFee?.toFixed(2)).toBe(confirmed.confirmedFee?.toFixed(2));
  });
});

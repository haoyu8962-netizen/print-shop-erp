import { randomUUID } from 'node:crypto';
import { createOrderSchema, type CreateOrderInput } from '@/lib/auth/schemas';
import { listActiveCraftOrderOptions } from '@/lib/craft';
import { db } from '@/lib/db';
import { createOrder } from '@/lib/order';
import { createOrderChangeRequest, previewOrderChangeRequestPricing, reviewOrderChangeRequest } from '@/lib/order/change-request';
import { loadExternalCreateOrderBootstrap } from '@/lib/order/create-order-bootstrap';
import { parseExternalCreateOrderCommand } from '@/lib/order/external-create-order-command';
import { buildExternalCreateOrderPayload } from '@/lib/order/external-create-order-payload';
import { finalizeFulfillmentPricing, previewFulfillmentPricing } from '@/lib/order/fulfillment-pricing';
import { createExternalOrderItem, normalizeExternalOrderItem } from '@/lib/order/order-item-configuration';
import { finalizeOrderPricing, previewOrderPricingReview } from '@/lib/order/pricing-review';
import { addFixtureDesign, submitWithLatestQuote, type FixtureActor } from './external-order';

type PackagingMode = CreateOrderInput['packagingGroups'][number]['mode'];

export type SubmittedOrderSpec = {
  purpose?: CreateOrderInput['purpose'];
  /** 每款总数。 */
  quantities: number[];
  /** 第二个地址（浙江）分到的各款数量。 */
  secondShipment?: number[];
  unitsPerBag: number;
  /** EACH 表示每款单独一个包装组，否则全部款式放进同一组。 */
  packaging: PackagingMode | 'EACH';
  /** 填写时全部款式改为专版，使用这种纸张；省略时为空白封。 */
  customPaper?: { paperType: string; paperWeightGsm: number };
  /** 改为 90.5 × 165 mm 专版的款式序号，只能由管理员核价。 */
  customSizeItems?: number[];
};

type ResolutionInput = NonNullable<Parameters<typeof reviewOrderChangeRequest>[0]['pendingChargeResolutions']>[number];

type ItemPriceInput = NonNullable<Parameters<typeof reviewOrderChangeRequest>[0]['itemPriceResolutions']>[number];

const PROVINCES = ['广东', '浙江'] as const;

/** 经外部销售建单并提交的多款、多地址工单。 */
export async function createSubmittedOrder(sales: FixtureActor, spec: SubmittedOrderSpec): Promise<string> {
  const id = await createPricedDraft(sales, spec);
  await submitWithLatestQuote(id, sales);
  return id;
}

/** 已补设计图、尚未提交的草稿。 */
export async function createPricedDraft(sales: FixtureActor, spec: SubmittedOrderSpec): Promise<string> {
  const command = parseExternalCreateOrderCommand(buildExternalCreateOrderPayload(await pricedOrderInput(spec)));
  if (!command.success) throw new Error(JSON.stringify(command));
  const created = await createOrder(command.data, sales);
  for (const itemId of created.itemIds) await addFixtureDesign(itemId, sales.id);
  return created.id;
}

/** 建单页提交的内容，也用于报价。 */
export async function pricedOrderInput(spec: SubmittedOrderSpec): Promise<CreateOrderInput> {
  const { options } = await loadExternalCreateOrderBootstrap();
  const crafts = await listActiveCraftOrderOptions();
  const blank = createExternalOrderItem(crafts, options.products, options.papers, '亚金');
  const base = spec.customPaper
    ? { ...normalizeExternalOrderItem({ item: { ...blank, pricingRoute: 'CUSTOM_SINGLE_FLAT_FOIL' }, crafts, products: options.products,
      paperMaterials: options.papers, resetPaper: true, resetSpecification: true }), ...spec.customPaper }
    : blank;
  const customSize = normalizeExternalOrderItem({
    item: { ...blank, pricingRoute: 'CUSTOM_SINGLE_FLAT_FOIL', customSizeRequested: true, actualWidthMm: 90.5, actualHeightMm: 165 },
    crafts, products: options.products, paperMaterials: options.papers, resetPaper: true, resetSpecification: true, preserveCustomSize: true,
  });
  const items = spec.quantities.map((quantity, index) => ({ ...(spec.customSizeItems?.includes(index) ? customSize : base), quantity, fig: index + 1, name: `款式 ${index + 1}` }));
  const group = (mode: PackagingMode, itemUnitsPerBag: (number | null)[], quantity: number) =>
    ({ name: null, mode, actualBagCount: Math.ceil(quantity / spec.unitsPerBag), itemUnitsPerBag });
  return createOrderSchema.parse({
    purpose: spec.purpose ?? 'STANDARD', customName: '改单计价测试', clientSubmissionId: randomUUID(), customerRef: null,
    receiverName: '收件人一', receiverPhone: '13800000000', receiverAddress: `${PROVINCES[0]}省测试路1号`, destinationProvince: PROVINCES[0],
    expressCode: null, packageRequirement: null, remark: null, isUrgent: false, isSfCollect: false, items,
    additionalShipments: spec.secondShipment ? [{
      receiverName: '收件人二', receiverPhone: '13900000000', receiverAddress: `${PROVINCES[1]}省测试路2号`, destinationProvince: PROVINCES[1],
      expressCode: null, itemQuantities: spec.secondShipment,
    }] : [],
    packagingGroups: spec.packaging === 'EACH'
      ? spec.quantities.map((quantity, index) => group('SINGLE_STYLE', spec.quantities.map((_, item) => item === index ? spec.unitsPerBag : null), quantity))
      : [group(spec.packaging, spec.quantities.map(() => spec.unitsPerBag), Math.max(...spec.quantities))],
  });
}

export function readPricedOrder(id: string) {
  return db.order.findUniqueOrThrow({ where: { id }, include: {
    items: { orderBy: { sequence: 'asc' } }, customerCharges: { include: { category: true }, orderBy: { businessKey: 'asc' } },
    packagingGroups: { include: { lines: true }, orderBy: { sequence: 'asc' } }, shipments: { include: { lines: true }, orderBy: { sequence: 'asc' } },
  } });
}
export type PricedOrder = Awaited<ReturnType<typeof readPricedOrder>>;

export function chargeOf(order: PricedOrder, sequence: number, category: 'SHIPPING_FEE' | 'PACKING_MATERIAL') {
  const charge = order.customerCharges.find((row) => row.businessKey === `SHIPMENT:${sequence}:${category}`);
  if (!charge) throw new Error(`找不到地址 ${sequence} 的 ${category}`);
  return charge;
}

/** 总额、加工费与各分项合计的差额；全部为 0 表示工单金额一致。 */
export function amountDifferences(order: PricedOrder) {
  const sum = (values: readonly ({ toString(): string } | null)[]) => values.reduce<number>((total, value) => total + Math.round(Number(value ?? 0) * 100), 0);
  const [charges, items, packaging] = [sum(order.customerCharges.map((row) => row.amount)), sum(order.items.map((row) => row.subtotal)), sum(order.packagingGroups.map((row) => row.subtotal))];
  return {
    total: sum([order.totalAmount]) - sum([order.processingAmount]) - charges,
    processing: sum([order.processingAmount]) - items - packaging,
    packaging: sum([order.packagingAmount]) - packaging,
  };
}
export const NO_DIFFERENCE = { total: 0, processing: 0, packaging: 0 };

export const AGREED_REASON = '客户协议价';

/** 管理员在“编辑全部收费”中核定指定款式、包装组或地址的金额，其余各项按当前金额带回。 */
export async function agreePrices(orderId: string, admin: FixtureActor, agreed: {
  items?: Record<number, string>; packaging?: Record<number, string>; shipping?: Record<number, string>; carton?: Record<number, string>;
}) {
  const preview = await previewOrderPricingReview(orderId, admin, new Date(), true);
  return finalizeOrderPricing({
    editAll: true, orderId, expectedOrderRevision: preview.orderRevision, expectedPriceRevision: preview.priceRevision, remark: null,
    items: preview.items.map((item, index) => ({ itemId: item.itemId, unitPrice: agreed.items?.[index] ?? item.currentUnitPrice,
      fixedFee: agreed.items?.[index] ? '0.00' : item.currentFixedFee, reason: AGREED_REASON })),
    packagingGroups: preview.packagingGroups.map((group, index) => ({ packagingGroupId: group.packagingGroupId, expectedMode: group.mode,
      expectedActualBagCount: group.actualBagCount, unitPrice: agreed.packaging?.[index] ?? group.currentUnitPrice, reason: AGREED_REASON })),
    orderCharges: preview.orderCharges.map((charge) => ({ chargeId: charge.chargeId, expectedBusinessKey: charge.businessKey, amount: charge.currentAmount ?? '0.00', reason: AGREED_REASON })),
    shipments: preview.shipments.map((shipment, index) => ({ shipmentId: shipment.shipmentId, expectedDestinationProvince: shipment.destinationProvince,
      expectedBillableWeightKg: shipment.billableWeightKg, shippingFee: agreed.shipping?.[index] ?? shipment.shipping.currentAmount ?? '0.00',
      packingMaterialFee: agreed.carton?.[index] ?? shipment.packaging.currentAmount ?? '0.00', reason: AGREED_REASON })),
  } as Parameters<typeof finalizeOrderPricing>[0], admin);
}

/** 管理员在“更正物流费用”中登记各地址的实际重量并确认运费；为 null 的地址不更正；页面提交全部地址，对应 ALL。 */
export async function registerWeights(orderId: string, admin: FixtureActor, weights: (string | null)[], scope: 'CHANGED' | 'ALL' = 'CHANGED') {
  const order = await readPricedOrder(orderId);
  const command = { orderId, isSfCollect: false, shipments: order.shipments.flatMap((shipment, index) => weights[index] == null && scope === 'CHANGED' ? [] : [{ shipmentId: shipment.id,
    destinationProvince: shipment.destinationProvince, weightKg: weights[index] ?? null, shippingFee: null, customerChargeOverrideReason: null }]) };
  const preview = await previewFulfillmentPricing(command, admin);
  if (!preview.canConfirm) throw new Error(preview.issues.join('；'));
  return finalizeFulfillmentPricing({ ...command, expectedOrderRevision: preview.expectedOrderRevision, expectedEditVersion: preview.expectedEditVersion,
    expectedWorkOrderVersion: preview.expectedWorkOrderVersion, expectedPriceRevision: preview.expectedPriceRevision,
    idempotencyKey: randomUUID(), previewToken: preview.previewToken }, admin);
}

export async function requestChange(orderId: string, actor: FixtureActor, changes: { index: number; quantity?: number; pack?: number; name?: string }[]) {
  const order = await readPricedOrder(orderId);
  return createOrderChangeRequest({ orderId, expectedRevision: order.revision, expectedWorkOrderVersion: order.workOrderVersion, type: 'MODIFY',
    modifyKind: 'OTHER', reason: '客户调整', items: changes.map(({ index, ...change }) => ({ operation: 'UPDATE' as const, itemId: order.items[index]!.id, ...change })) }, actor);
}

export async function previewAndApprove(requestId: string, admin: FixtureActor, pendingChargeResolutions: ResolutionInput[] = [], itemPriceResolutions: ItemPriceInput[] = []) {
  const preview = await previewOrderChangeRequestPricing(requestId, admin, { pendingChargeResolutions, itemPriceResolutions });
  const reviewed = await reviewOrderChangeRequest({ requestId, decision: 'APPROVE', reviewRemark: null, expectedPriceRevision: preview.priceRevision,
    expectedQuoteToken: preview.quoteToken ?? undefined, expectedProductionFactsToken: preview.productionFactsToken, pendingChargeResolutions, itemPriceResolutions }, admin);
  return { preview, reviewed };
}

/** 按预览列出的待核项目填写金额。 */
export function resolvePendingCharges(
  preview: Pick<Awaited<ReturnType<typeof previewOrderChangeRequestPricing>>, 'pendingCharges'>,
  amounts: Record<string, string>,
  reason = '承运商报价',
): ResolutionInput[] {
  return preview.pendingCharges.map((charge) => ({ businessKey: charge.businessKey, shipmentId: charge.shipmentId, expectedSequence: charge.shipmentSequence,
    expectedProjectedQuantity: charge.projectedQuantity, expectedDestinationProvince: charge.destinationProvince, amount: amounts[charge.businessKey]!, reason }));
}

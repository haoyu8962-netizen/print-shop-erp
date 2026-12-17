import { randomUUID } from 'node:crypto';
import { Role } from '@/generated/prisma/enums';
import { createOrderSchema, type CreateOrderInput } from '@/lib/auth/schemas';
import { listActiveCraftOrderOptions } from '@/lib/craft';
import { db } from '@/lib/db';
import { createOrder, OrderQuoteChangedError, submitOrder } from '@/lib/order';
import { adminCreatePriceFactsKey, adminPackagingPriceFactsKey } from '@/lib/order/admin-create-price';
import { loadExternalCreateOrderBootstrap } from '@/lib/order/create-order-bootstrap';
import { parseExternalCreateOrderCommand } from '@/lib/order/external-create-order-command';
import { buildExternalCreateOrderPayload } from '@/lib/order/external-create-order-payload';
import { createBlankItem, createExternalOrderItem, normalizeExternalOrderItem } from '@/lib/order/order-item-configuration';
import { finalizeOrderPricing, previewOrderPricingReview } from '@/lib/order/pricing-review';

export type FixtureActor = { id: string; role: Role };

const url = process.env.DATABASE_URL;
/** 夹具经真实领域入口写库，只允许一次性测试库（库名含 e2e / test / ci 分段）。 */
export const disposableDatabase = Boolean(url && /(?:^|_)(?:e2e|test|ci)(?:_|$)/.test(new URL(url).pathname.slice(1)));

export async function createFixtureUser(id: string, role: Role, displayName: string): Promise<FixtureActor> {
  await db.user.create({ data: { id, username: id, displayName, password: 'not-a-login-hash', role,
    ...(role === Role.WORKER ? { workerType: 'MACHINE' as const, machineType: 'HAND_PRESS' as const } : {}) } });
  return { id, role };
}

type ExternalDraftInput = {
  purpose?: CreateOrderInput['purpose']; quantity: number; unitsPerBag: number; isSfCollect?: boolean;
  packagingMode?: CreateOrderInput['packagingGroups'][number]['mode'];
  /** 建单时分到第二个广东地址的件数。 */
  secondShipmentQuantity?: number;
  /** 再加一款规格相同的款式，两款按相同的每袋数量混装；填数字时为第二款的数量，否则与第一款相同。 */
  mixedSecondStyle?: boolean | number;
  /** 与 mixedSecondStyle 同用：第二款改为改尺寸的专版，须由管理员核价。 */
  customSizeSecondStyle?: boolean;
};

/** 大号封局部烫哑金，160g 珠光艳闪。 */
async function externalOrderInput(input: ExternalDraftInput): Promise<CreateOrderInput> {
  const { options } = await loadExternalCreateOrderBootstrap();
  const crafts = await listActiveCraftOrderOptions();
  const item = { ...createExternalOrderItem(crafts, options.products, options.papers, '亚金'), quantity: input.quantity };
  const second = input.customSizeSecondStyle
    ? normalizeExternalOrderItem({ item: { ...item, pricingRoute: 'CUSTOM_SINGLE_FLAT_FOIL', customSizeRequested: true, actualWidthMm: 90.5, actualHeightMm: 165 },
      crafts, products: options.products, paperMaterials: options.papers, resetPaper: true, resetSpecification: true, preserveCustomSize: true })
    : item;
  return createOrderSchema.parse({
    purpose: input.purpose ?? 'STANDARD', customName: item.name, clientSubmissionId: randomUUID(), customerRef: null,
    receiverName: '测试收件人', receiverPhone: '13800000000', receiverAddress: '广东省佛山市测试路1号', destinationProvince: '广东',
    expressCode: null, packageRequirement: null, remark: null, isUrgent: false, isSfCollect: input.isSfCollect ?? false,
    items: input.mixedSecondStyle ? [item, { ...second, fig: 2, name: `${item.name} B 款`, ...(typeof input.mixedSecondStyle === 'number' ? { quantity: input.mixedSecondStyle } : {}) }] : [item], additionalShipments: input.secondShipmentQuantity ? [{
      receiverName: '第二收件人', receiverPhone: '13900000000', receiverAddress: '广东省广州市测试路2号', destinationProvince: '广东',
      expressCode: null, itemQuantities: [input.secondShipmentQuantity],
    }] : [],
    packagingGroups: [{ name: null, mode: input.packagingMode ?? (input.mixedSecondStyle ? 'MIXED_STYLE' : 'SINGLE_STYLE'), actualBagCount: Math.ceil(input.quantity / input.unitsPerBag),
      itemUnitsPerBag: input.mixedSecondStyle ? [input.unitsPerBag, input.unitsPerBag] : [input.unitsPerBag] }],
  });
}

/** 经外部销售建单入口保存草稿并补设计图。 */
export async function createExternalDraft(sales: FixtureActor, input: ExternalDraftInput) {
  const command = parseExternalCreateOrderCommand(buildExternalCreateOrderPayload(await externalOrderInput(input)));
  if (!command.success) throw new Error(JSON.stringify(command));
  const created = await createOrder(command.data, sales);
  for (const itemId of created.itemIds) await addFixtureDesign(itemId, sales.id);
  return created.id;
}

/** 管理员代外部销售保存 1,000 个的到付草稿，并议定款式加工费或包装单价；除议价外的费用都能自动计算。 */
export async function createAdminPricedDraft(admin: FixtureActor, sales: FixtureActor, agreed: { itemAmount?: string; packagingAmount?: string }) {
  const input = await externalOrderInput({ quantity: 1000, unitsPerBag: 10, isSfCollect: true });
  const [item, group] = [input.items[0]!, input.packagingGroups[0]!];
  const reason = '客户协议价';
  const created = await createOrder({ ...input, externalSalesUserId: sales.id,
    items: [{ ...item, ...(agreed.itemAmount ? { adminPrice: { factsKey: adminCreatePriceFactsKey(item), amount: agreed.itemAmount, reason } } : {}) }],
    packagingGroups: [{ ...group, ...(agreed.packagingAmount ? { adminPrice: { factsKey: adminPackagingPriceFactsKey(group, [item.quantity], []), amount: agreed.packagingAmount, reason } } : {}) }],
  }, admin);
  await addFixtureDesign(created.itemIds[0]!, admin.id);
  return created.id;
}

/** 两件样品，默认寄往广东；经外部销售建单入口保存草稿。 */
export async function createSampleShipmentDraft(sales: FixtureActor, isSfCollect = false, destinationProvince = '广东') {
  const parsed = createOrderSchema.parse({
    purpose: 'SAMPLE_SHIPMENT', customName: '样品', clientSubmissionId: randomUUID(), customerRef: null,
    receiverName: '测试收件人', receiverPhone: '13800000000', receiverAddress: destinationProvince === '广东' ? '广东省佛山市测试路1号' : `${destinationProvince}测试路1号`, destinationProvince,
    expressCode: null, packageRequirement: null, remark: null, isUrgent: false, isSfCollect,
    items: [{ ...createBlankItem([]), name: '样品', pricingRoute: 'MANUAL_QUOTE', quantity: 2, pack: null, crafts: [],
      frontFoilColors: [], backFoilColors: [], foilColors: [], foilTechnique: 'NONE', hasLocalFoil: null }],
    additionalShipments: [], packagingGroups: [],
  });
  return (await createOrder(parsed, sales)).id;
}

export async function addFixtureDesign(orderItemId: string, uploadedBy: string) {
  await db.orderItemDesign.create({ data: { orderItemId, fileType: 'IMAGE', fileName: 'fixture.png', fileSize: 68, uploadedBy,
    fileUrl: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aMioAAAAASUVORK5CYII=' } });
}

/** 与页面一致：先取得最新报价，再用该凭证确认提交。 */
export async function submitWithLatestQuote(orderId: string, sales: FixtureActor) {
  const offered = await submitOrder(orderId, sales, new Date(), 'expired').then(
    () => { throw new Error('过期报价不应提交成功'); },
    (error: unknown) => { if (error instanceof OrderQuoteChangedError) return error; throw error; },
  );
  return { offered: { total: offered.quotedFee, completeness: offered.quotedFeeCompleteness, token: offered.quoteToken },
    submitted: await submitOrder(orderId, sales, new Date(), offered.quoteToken) };
}

export async function confirmProofTotal(orderId: string, admin: FixtureActor, amount: string) {
  const preview = await previewOrderPricingReview(orderId, admin);
  await finalizeOrderPricing({
    orderId, expectedOrderRevision: preview.orderRevision, expectedPriceRevision: preview.priceRevision, items: [], shipments: [], remark: null,
    packagingGroups: preview.packagingGroups.map(group => ({ packagingGroupId: group.packagingGroupId, expectedMode: group.mode, expectedActualBagCount: group.actualBagCount })),
    orderCharges: preview.orderCharges.map(charge => ({ chargeId: charge.chargeId, expectedBusinessKey: charge.businessKey, amount, reason: '打样整单价' })),
  }, admin);
}

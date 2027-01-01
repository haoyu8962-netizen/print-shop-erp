import { randomUUID } from 'node:crypto';
import { createOrderSchema } from '@/lib/auth/schemas';
import { listActiveCraftOrderOptions } from '@/lib/craft';
import { createOrder } from '@/lib/order';
import { loadExternalCreateOrderBootstrap } from '@/lib/order/create-order-bootstrap';
import { parseExternalCreateOrderCommand } from '@/lib/order/external-create-order-command';
import { buildExternalCreateOrderPayload } from '@/lib/order/external-create-order-payload';
import { createExternalOrderItem, normalizeExternalOrderItem } from '@/lib/order/order-item-configuration';
import { addFixtureDesign, submitWithLatestQuote, type FixtureActor } from './external-order';

export type FoilStyle = { route: 'CUSTOM_SINGLE_FLAT_FOIL' | 'COLOR_PRINT'; colors: string[]; technique?: 'FLAT' | 'RELIEF' };

/** 已提交的专版烫金或彩印工单，每款 2,000 个、每袋 10 个，单独包装；寄往香港的运费待核定，工单停在待工厂确认；寄往广东的费用全部自动算出，工单直接为已接单。 */
export async function createSubmittedFoilOrder(sales: FixtureActor, styles: FoilStyle[], province = '香港'): Promise<string> {
  const quantity = 2000;
  const { options } = await loadExternalCreateOrderBootstrap();
  const crafts = await listActiveCraftOrderOptions();
  const items = styles.map((style, index) => ({
    ...normalizeExternalOrderItem({
      item: {
        ...createExternalOrderItem(crafts, options.products, options.papers, '亚金'),
        pricingRoute: style.route, frontFoilColors: style.colors, backFoilColors: [], foilTechnique: style.technique ?? 'FLAT',
        hasLocalFoil: style.route === 'COLOR_PRINT' && style.colors.length > 0,
      },
      crafts, products: options.products, paperMaterials: options.papers, resetPaper: true, resetSpecification: true,
    }),
    quantity, fig: index + 1, name: `款式 ${index + 1}`,
  }));
  const input = createOrderSchema.parse({
    purpose: 'STANDARD', customName: '改颜色测试', clientSubmissionId: randomUUID(), customerRef: null,
    receiverName: '测试收件人', receiverPhone: '13800000000', receiverAddress: `${province}测试路1号`, destinationProvince: province,
    expressCode: null, packageRequirement: null, remark: null, isUrgent: false, isSfCollect: false, items, additionalShipments: [],
    packagingGroups: items.map((_, index) => ({ name: null, mode: 'SINGLE_STYLE', actualBagCount: quantity / 10, itemUnitsPerBag: items.map((__, item) => item === index ? 10 : null) })),
  });
  const command = parseExternalCreateOrderCommand(buildExternalCreateOrderPayload(input));
  if (!command.success) throw new Error(JSON.stringify(command));
  const created = await createOrder(command.data, sales);
  for (const itemId of created.itemIds) await addFixtureDesign(itemId, sales.id);
  await submitWithLatestQuote(created.id, sales);
  return created.id;
}

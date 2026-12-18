import { z } from 'zod';
import type { CreateOrderInput } from '@/lib/auth/schemas';
import { unavailableOrderItemSelections } from '@/lib/order/order-item-availability';
import type { ExternalOrderCatalogProduct, ExternalOrderPaperMaterial } from '@/lib/order/order-item-catalog';
import { createBlankItem, normalizeExternalOrderItem } from '@/lib/order/order-item-configuration';
import type { PricingCraftIdentity } from '@/lib/order/pricing-route';
import {
  workbenchItemQuoteSchema,
  type WorkbenchItemQuoteInput,
} from '@/lib/workbench/item-quote';

const transferSchema = workbenchItemQuoteSchema.extend({
  expiresAt: z.number().int().positive(),
});
const TRANSFER_TTL_MS = 30 * 60 * 1000;
export function workbenchTransferKey(scope: string, id: string): string {
  return `workbench-order:${scope}:${id}`;
}
export function saveWorkbenchTransfer(
  storage: Pick<Storage, 'setItem'>,
  scope: string,
  input: WorkbenchItemQuoteInput,
): string {
  const parsed = workbenchItemQuoteSchema.parse(input);
  const id = globalThis.crypto.randomUUID();
  storage.setItem(
    workbenchTransferKey(scope, id),
    JSON.stringify({ ...parsed, expiresAt: Date.now() + TRANSFER_TTL_MS }),
  );
  return id;
}
/** Browser storage is untrusted. Only item facts survive; never quote amounts. */
export function readWorkbenchTransfer(
  storage: Pick<Storage, 'getItem'>,
  scope: string,
  id: string,
): WorkbenchItemQuoteInput | null {
  if (!/^[\da-f-]{36}$/i.test(id)) return null;
  const raw = storage.getItem(workbenchTransferKey(scope, id));
  if (!raw || raw.length > 20000) return null;
  try {
    const parsed = transferSchema.safeParse(JSON.parse(raw));
    if (!parsed.success || parsed.data.expiresAt <= Date.now()) return null;
    return { item: parsed.data.item };
  } catch {
    return null;
  }
}

/** 按当前目录核对带入的款式；纸张、克重、规格已停用或缺货，或匹配结果与报价时不同，返回 null。 */
export function matchWorkbenchTransferItem(
  input: WorkbenchItemQuoteInput,
  { crafts, products, papers }: {
    crafts: readonly PricingCraftIdentity[];
    products: readonly ExternalOrderCatalogProduct[];
    papers?: readonly ExternalOrderPaperMaterial[];
  },
): CreateOrderInput['items'][number] | null {
  const requested = { ...createBlankItem(crafts), ...input.item };
  if (unavailableOrderItemSelections(requested, products, papers).length > 0) return null;
  const normalized = normalizeExternalOrderItem({
    item: requested,
    crafts,
    products,
    paperMaterials: papers,
    preserveCustomSize: true,
  });
  const facts = (item: CreateOrderInput['items'][number]) =>
    JSON.stringify([
      item.productId,
      item.pricingRoute,
      item.specification,
      item.paperType,
      item.paperWeightGsm,
      item.frontFoilColors,
      item.backFoilColors,
      item.foilTechnique,
      item.hasLocalFoil,
      item.lamination,
      item.actualWidthMm,
      item.customSizeRequested === true,
      item.actualHeightMm,
    ]);
  return facts(normalized) === facts(requested) ? normalized : null;
}

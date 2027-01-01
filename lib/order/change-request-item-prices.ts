import Decimal from 'decimal.js';
import type { OrderChangeItemPriceResolutionInput } from '../auth/schemas';
import type { ConfirmedItemPrice } from '../price/create-order/types';
import { isTrustedAdminItemPricingSnapshot, type AdminItemPricingSnapshotFacts } from './admin-pricing-snapshot';
import { OrderChangeRequestError } from './change-request-error';
import { orderItemMessageLabel, orderItemRowLabel } from './item-label';

type StoredItem = AdminItemPricingSnapshotFacts & { sequence: number; name: string; pricingSnapshot: unknown };
type Repriced = { name: string; quantity: number };

/** 修改了计价内容的改尺寸款，须由审核人填写新单价；尚未填写时单价、固定费用和依据为空。 */
export type OrderChangePendingItemPrice = {
  itemId: string;
  label: string;
  previousQuantity: number;
  quantity: number;
  previousUnitPrice: string;
  previousFixedFee: string;
  previousSubtotal: string;
  previousReason: string | null;
  unitPrice: string | null;
  fixedFee: string | null;
  reason: string | null;
};

export type ItemPricePlan = {
  /** 计价时代替自动报价的单价；尚未填写的款式暂按 0 计算，不能批准。 */
  confirmedPrices: ReadonlyMap<string, ConfirmedItemPrice>;
  pendingItemPrices: OrderChangePendingItemPrice[];
  /** 审核人已填写的单价。 */
  resolved: ReadonlyMap<string, ConfirmedItemPrice>;
  /** 仍待填写单价的款式。 */
  missingIds: ReadonlySet<string>;
};

/**
 * 改尺寸款没有自动报价。核定过且内容没有变化的沿用原单价；内容有变化的由审核人填写。
 * 从未核定过的款式不在此列，仍须先在工厂确认环节完成核价。
 */
export function planCustomSizePrices(input: {
  items: readonly StoredItem[];
  /** 计价内容有变化的原款式及其修改后的名称和数量；改选目录规格的款式不再是改尺寸。 */
  repriced: ReadonlyMap<string, Repriced>;
  reselectedItemIds: ReadonlySet<string>;
  resolutions: readonly OrderChangeItemPriceResolutionInput[];
}): ItemPricePlan {
  const submitted = new Map(input.resolutions.map((resolution) => [resolution.itemId, resolution]));
  const confirmedPrices = new Map<string, ConfirmedItemPrice>();
  const resolved = new Map<string, ConfirmedItemPrice>();
  const missingIds = new Set<string>();
  const pendingItemPrices: OrderChangePendingItemPrice[] = [];
  for (const item of input.items) {
    if (!item.customSizeRequested || input.reselectedItemIds.has(item.id) || !isTrustedAdminItemPricingSnapshot(item.pricingSnapshot, item)) continue;
    const previous = { unitPrice: new Decimal(item.unitPrice.toString()).toFixed(4), fixedFee: new Decimal(item.fixedFee.toString()).toFixed(2), reason: item.priceOverrideReason?.trim() || null };
    const change = input.repriced.get(item.id);
    if (!change) {
      confirmedPrices.set(item.id, previous);
      continue;
    }
    const resolution = submitted.get(item.id);
    submitted.delete(item.id);
    if (resolution && resolution.expectedQuantity !== change.quantity) {
      throw new OrderChangeRequestError(`${orderItemMessageLabel({ sequence: item.sequence, name: change.name })}的数量已变化，请刷新计价预览后重新填写单价`);
    }
    const price = resolution ? { unitPrice: resolution.unitPrice, fixedFee: resolution.fixedFee, reason: resolution.reason } : null;
    if (price) resolved.set(item.id, price);
    else missingIds.add(item.id);
    confirmedPrices.set(item.id, price ?? { unitPrice: '0', fixedFee: '0', reason: null });
    pendingItemPrices.push({
      itemId: item.id, label: orderItemRowLabel({ sequence: item.sequence, name: change.name }),
      previousQuantity: item.quantity, quantity: change.quantity,
      previousUnitPrice: previous.unitPrice, previousFixedFee: previous.fixedFee, previousSubtotal: new Decimal(item.subtotal.toString()).toFixed(2), previousReason: previous.reason,
      unitPrice: price?.unitPrice ?? null, fixedFee: price?.fixedFee ?? null, reason: price?.reason ?? null,
    });
  }
  if (submitted.size > 0) throw new OrderChangeRequestError('提交的单价包含不需要人工填写的款式，请刷新计价预览');
  return { confirmedPrices, pendingItemPrices, resolved, missingIds };
}

import Decimal from 'decimal.js';
import {
  isTrustedAdminItemPricingSnapshot,
  isTrustedAdminPackagingPricingSnapshot,
  type AdminItemPricingSnapshotFacts,
  type AdminPackagingPricingSnapshotFacts,
} from './admin-pricing-snapshot';
import {
  isAgreedCharge,
  LOGISTICS_CHARGE_CATEGORIES,
  logisticsBusinessKey,
  sameMoney,
  suggestedCharges,
  type LogisticsChargeDecisions,
  type StoredCharge,
} from './change-request-logistics';
import { pendingChargeLabel } from './change-request-display';
import type { CatalogCreateOrderQuoteCalculation } from './create-order-quote-service';
import { orderItemRowLabel } from './item-label';

type Money = { toString(): string };
type PricedItem = AdminItemPricingSnapshotFacts & { fig: number | null; sequence: number; name: string; pricingSnapshot: unknown; suggestedSubtotal?: Money | null };
type PricedGroup = AdminPackagingPricingSnapshotFacts & { sequence: number; pricingSnapshot: unknown; suggestedSubtotal?: Money | null };

/** 单价和固定费用；包装组没有固定费用。 */
type ChangeRates = { unitPrice: string | null; fixedFee: string | null };

/** 批准修改后金额会变化，或核定单价、固定费用会被替换的一款、一个包装组或一项收费。 */
export type OrderChangeAmountChange = {
  kind: 'ITEM' | 'PACKAGING' | 'CHARGE';
  /** 款式或包装组的编号；收费为业务键。 */
  key: string;
  label: string;
  before: string | null;
  /** 为空表示批准时或批准后须由管理员核定。 */
  after: string | null;
  /** 原金额由管理员核定，且与当时的系统建议不同。 */
  confirmed: boolean;
  reason: string | null;
  /** 核定过的单价或固定费用与新报价不同时的前后值；小计可能恰好不变。 */
  rates?: { before: ChangeRates; after: ChangeRates } | null;
};

/** 修改后沿用的管理员核定单价和包装价。 */
export type RetainedPrices = {
  itemIds: ReadonlySet<string>;
  groupIds: ReadonlySet<string>;
  /** 沿用金额与自动报价的差额合计。 */
  difference: string;
};

type AmountPlanInput = {
  calculation: Pick<CatalogCreateOrderQuoteCalculation, 'processing' | 'quote'>;
  /** 与自动报价的款式结果按顺序对应。 */
  projectedItemKeys: readonly string[];
  items: readonly PricedItem[];
  packagingGroups: readonly PricedGroup[];
};

function quotedAmounts({ calculation, projectedItemKeys }: AmountPlanInput) {
  return {
    items: new Map(calculation.processing.items.map((quote, index) => [projectedItemKeys[index], quote])),
    groups: new Map(calculation.processing.packaging.groups.map((quote) => [quote.groupKey, quote])),
  };
}

/**
 * 计价内容没有变化的款式沿用可信的管理员核定单价；各款数量、每袋数量和袋数都没有变化的
 * 包装组沿用可信的核定包装价。其余款式和包装组按现行价格重新报价。
 */
export function retainConfirmedPrices(input: AmountPlanInput & {
  repricedItemIds: ReadonlySet<string>;
  repackedItemIds: ReadonlySet<string>;
}): RetainedPrices {
  const quoted = quotedAmounts(input);
  const bagCounts = new Map(input.calculation.quote.packagingGroups.map((group) => [group.groupKey, group.bagCount]));
  const items = input.items.filter((item) =>
    !input.repricedItemIds.has(item.id) && isTrustedAdminItemPricingSnapshot(item.pricingSnapshot, item));
  const groups = input.packagingGroups.filter((group) =>
    bagCounts.get(group.id) === group.actualBagCount &&
    !group.lines.some((line) => input.repackedItemIds.has(line.orderItemId)) &&
    isTrustedAdminPackagingPricingSnapshot(group.pricingSnapshot, group));
  const difference = [
    ...items.map((item) => new Decimal(item.subtotal.toString()).minus(quoted.items.get(item.id)?.suggestedSubtotal ?? 0)),
    ...groups.map((group) => new Decimal(group.subtotal.toString()).minus(quoted.groups.get(group.id)?.suggestedSubtotal ?? 0)),
  ].reduce((sum, value) => sum.plus(value), new Decimal(0));
  return {
    itemIds: new Set(items.map((item) => item.id)),
    groupIds: new Set(groups.map((group) => group.id)),
    difference: difference.toFixed(2),
  };
}

/** 审批凭证绑定的沿用金额：款式、包装组和物流收费。 */
export function retainedAmountEvidence(input: {
  retained: RetainedPrices;
  decisions: LogisticsChargeDecisions;
  items: readonly PricedItem[];
  packagingGroups: readonly PricedGroup[];
  customerCharges: readonly StoredCharge[];
}): { key: string; amount: string }[] {
  return [
    ...input.items.filter((item) => input.retained.itemIds.has(item.id)).map((item) => ({ key: `ITEM:${item.id}`, amount: item.subtotal.toString() })),
    ...input.packagingGroups.filter((group) => input.retained.groupIds.has(group.id)).map((group) => ({ key: `PACKAGING:${group.id}`, amount: group.subtotal.toString() })),
    ...input.customerCharges.filter((charge) => input.decisions.preservedKeys.has(charge.businessKey)).map((charge) => ({ key: charge.businessKey, amount: String(charge.amount) })),
  ];
}

function plateAmountChange(charges: readonly StoredCharge[], pending: boolean): OrderChangeAmountChange[] {
  const plates = charges.filter((charge) => charge.category.code === 'PLATE_MAKING_FEE' && charge.amount !== null);
  const before = plates.reduce((sum, charge) => sum.plus(String(charge.amount)), new Decimal(0));
  return [{
    kind: 'CHARGE', key: 'PLATE_MAKING_FEE', label: '制版费', before: before.toFixed(2), after: before.isZero() || !pending ? '0.00' : null,
    confirmed: !before.isZero(), reason: plates.find((charge) => charge.overrideReason?.trim())?.overrideReason?.trim() ?? null,
  }];
}

/** 核定过的单价或固定费用与新报价相同时返回 null。 */
function replacedRates(
  trusted: boolean,
  current: { unitPrice: Money; fixedFee: Money | null },
  next: { suggestedUnitPrice: string | null; suggestedFixedFee?: string | null } | undefined,
): OrderChangeAmountChange['rates'] {
  if (!trusted) return null;
  const text = (value: Money | null | undefined, places: number) => value == null ? null : new Decimal(value.toString()).toFixed(places);
  const before = { unitPrice: text(current.unitPrice, 4), fixedFee: text(current.fixedFee, 2) };
  const after = { unitPrice: text(next?.suggestedUnitPrice, 4), fixedFee: current.fixedFee === null ? null : text(next?.suggestedFixedFee, 2) };
  return before.unitPrice === after.unitPrice && before.fixedFee === after.fixedFee ? null : { before, after };
}

/** 列出批准后金额会变化或核定单价会被替换的全部款式、包装组和收费，包括申请没有直接修改的项目。 */
export function collectAmountChanges(input: AmountPlanInput & {
  calculation: CatalogCreateOrderQuoteCalculation;
  retained: RetainedPrices;
  itemNames: ReadonlyMap<string, string>;
  shipments: readonly { id: string; sequence: number }[];
  customerCharges: readonly StoredCharge[];
  /** 本次是否重新计算快递费和纸箱费。 */
  logistics: { decisions: LogisticsChargeDecisions; resolutions: ReadonlyMap<string, { amount: string }> } | null;
  /** 本次是否重置制版费；pending 表示重置后须重新核定。 */
  plateReset: { pending: boolean } | null;
  /** 尚未填写新单价的款式，新金额待核定。 */
  unpricedItemIds: ReadonlySet<string>;
}): OrderChangeAmountChange[] {
  const quoted = quotedAmounts(input);
  const negotiated = (trusted: boolean, amount: Money, suggested: Money | null | undefined) => trusted && !sameMoney(amount, suggested ?? null);
  // 改过单价但小计恰好等于当时建议的，以填写的依据判断。
  const agreed = (trusted: boolean, row: { subtotal: Money; suggestedSubtotal?: Money | null; priceOverrideReason: string | null }) =>
    negotiated(trusted, row.subtotal, row.suggestedSubtotal) || (trusted && Boolean(row.priceOverrideReason?.trim()));
  const rows: OrderChangeAmountChange[] = [
    ...input.items.filter((item) => !input.retained.itemIds.has(item.id)).map((item) => {
      const trusted = isTrustedAdminItemPricingSnapshot(item.pricingSnapshot, item);
      const quote = input.unpricedItemIds.has(item.id) ? undefined : quoted.items.get(item.id);
      return {
        kind: 'ITEM' as const, key: item.id, label: orderItemRowLabel({ fig: item.fig, sequence: item.sequence, name: input.itemNames.get(item.id) ?? item.name }),
        before: item.subtotal.toString(), after: quote?.suggestedSubtotal ?? null,
        confirmed: agreed(trusted, item), reason: item.priceOverrideReason, rates: replacedRates(trusted, item, quote),
      };
    }),
    ...input.packagingGroups.filter((group) => !input.retained.groupIds.has(group.id)).map((group) => {
      const trusted = isTrustedAdminPackagingPricingSnapshot(group.pricingSnapshot, group);
      const quote = quoted.groups.get(group.id);
      return {
        kind: 'PACKAGING' as const, key: group.id, label: `包装组 ${group.sequence}`,
        before: group.subtotal.toString(), after: quote?.suggestedSubtotal ?? null,
        confirmed: agreed(trusted, group), reason: group.priceOverrideReason,
        rates: replacedRates(trusted, { unitPrice: group.unitPrice, fixedFee: null }, quote),
      };
    }),
  ];
  if (input.logistics) {
    const { decisions, resolutions } = input.logistics;
    const suggestions = suggestedCharges(input.calculation, input.shipments);
    const chargeByKey = new Map(input.customerCharges.map((charge) => [charge.businessKey, charge]));
    const reviewKeys = new Set(decisions.reviews.map((review) => review.businessKey));
    for (const shipment of input.shipments) {
      for (const categoryCode of LOGISTICS_CHARGE_CATEGORIES) {
        const key = logisticsBusinessKey(shipment.sequence, categoryCode);
        const charge = chargeByKey.get(key);
        if (!charge || decisions.preservedKeys.has(key)) continue;
        rows.push({
          kind: 'CHARGE', key, label: pendingChargeLabel({ categoryCode, shipmentSequence: shipment.sequence }),
          before: charge.amount === null ? null : String(charge.amount),
          after: reviewKeys.has(key) ? (resolutions.get(key)?.amount ?? null) : (suggestions.get(key)?.amount ?? '0.00'),
          confirmed: isAgreedCharge(charge),
          reason: charge.overrideReason,
        });
      }
    }
  }
  if (input.plateReset) rows.push(...plateAmountChange(input.customerCharges, input.plateReset.pending));
  const money = (value: string | null) => value === null ? null : new Decimal(value).toFixed(2);
  return rows
    .map((row) => ({ ...row, before: money(row.before), after: money(row.after), reason: row.reason?.trim() || null }))
    .filter((row) => row.before !== row.after || row.rates);
}

import Decimal from 'decimal.js';
import { OrderCustomerChargeStatus } from '../../generated/prisma/enums';
import type { CatalogCreateOrderQuoteCalculation } from './create-order-quote-service';
import { isAgreedAmountSnapshot, isTrustedAdminChargePricingSnapshot } from './admin-pricing-snapshot';

export const LOGISTICS_CHARGE_CATEGORIES = ['SHIPPING_FEE', 'PACKING_MATERIAL'] as const;
export type LogisticsChargeCategory = (typeof LOGISTICS_CHARGE_CATEGORIES)[number];

export type StoredCharge = Omit<Parameters<typeof isTrustedAdminChargePricingSnapshot>[1], 'amount'> & {
  amount: { toString(): string } | null;
  pricingSnapshot: unknown;
};
type Shipment = { id: string; sequence: number };

/** 须由审核人填写金额和依据的物流收费。 */
type LogisticsChargeReview = {
  businessKey: string;
  categoryCode: LogisticsChargeCategory;
  shipmentId: string;
  shipmentKey: string;
  description: string;
  errors: string[];
  /** 修改前的金额和依据；修改前也没有金额时为空。 */
  previousAmount: string | null;
  previousReason: string | null;
  /** 按修改后内容计算的建议金额；不能自动计算时为空。 */
  suggestedAmount: string | null;
};

export type LogisticsChargeDecisions = {
  /** 原样保留管理员核定金额和依据的收费。 */
  preservedKeys: ReadonlySet<string>;
  /** 保留金额与自动建议的差额合计。 */
  preservedDifference: string;
  reviews: readonly LogisticsChargeReview[];
};

export function logisticsBusinessKey(shipmentKey: string | number, category: LogisticsChargeCategory): string {
  return `SHIPMENT:${shipmentKey}:${category}`;
}

/** 已由管理员核定、快照与收费行一致且金额有效的收费。 */
export function isAdminConfirmedCharge<T extends StoredCharge>(charge: T): charge is T & { amount: NonNullable<T['amount']> } {
  return charge.amount !== null &&
    charge.status !== OrderCustomerChargeStatus.PENDING_AMOUNT &&
    charge.status !== OrderCustomerChargeStatus.WAIVED &&
    isTrustedAdminChargePricingSnapshot(charge.pricingSnapshot, { ...charge, amount: charge.amount });
}

/**
 * 管理员议定了金额的收费：金额与当时建议不同；或改单时保留、重新填写过，只是恰好等于建议。
 * 核价时直接确认建议金额的不算议定。
 */
export function isAgreedCharge<T extends StoredCharge>(charge: T): charge is T & { amount: NonNullable<T['amount']> } {
  return isAdminConfirmedCharge(charge) &&
    (!sameMoney(charge.suggestedAmount, charge.amount) || isAgreedAmountSnapshot(charge.pricingSnapshot));
}

export function sameMoney(left: { toString(): string } | null, right: { toString(): string } | null): boolean {
  return left !== null && right !== null && new Decimal(left.toString()).equals(right.toString());
}

/** 各收费按修改后内容的自动建议；整单纸箱费记在第 1 个地址，其余地址为 0。 */
export function suggestedCharges(calculation: CatalogCreateOrderQuoteCalculation, shipments: readonly Shipment[]) {
  const lineByCode = new Map(calculation.quote.order.lines.map((line) => [line.code as string, line]));
  type Suggestion = { amount: string | null; pending: boolean; label: string; errors: string[] };
  return new Map(shipments.flatMap((shipment): [string, Suggestion][] => {
    const shipping = lineByCode.get(`SHIPPING:${shipment.sequence}`);
    const carton = shipment.sequence === 1 ? lineByCode.get('CARTON') : undefined;
    return [
      [logisticsBusinessKey(shipment.sequence, 'SHIPPING_FEE'), {
        amount: shipping?.amount ?? null, pending: shipping?.status === 'PENDING_AMOUNT', label: shipping?.label ?? '快递费', errors: [...(shipping?.errors ?? [])],
      }],
      [logisticsBusinessKey(shipment.sequence, 'PACKING_MATERIAL'), {
        amount: shipment.sequence === 1 ? (carton?.amount ?? null) : '0.00', pending: false, label: '纸箱费', errors: [],
      }],
    ];
  }));
}

/**
 * 决定修改后每项物流收费的来源。分货没有变化的地址保留管理员核定金额；分货变化的地址，
 * 议定的金额等于新建议时保留金额和依据，不等时不能沿用也不能直接改成自动价，交审核人填写。
 * 没有议定过的金额随修改后的内容重新计算。
 */
export function decideLogisticsCharges(input: {
  calculation: CatalogCreateOrderQuoteCalculation;
  shipments: readonly Shipment[];
  charges: readonly StoredCharge[];
  changedShipmentIds: ReadonlySet<string>;
}): LogisticsChargeDecisions {
  const suggestions = suggestedCharges(input.calculation, input.shipments);
  const chargeByKey = new Map(input.charges.map((charge) => [charge.businessKey, charge]));
  const preservedKeys = new Set<string>();
  let preservedDifference = new Decimal(0);
  const reviews: LogisticsChargeReview[] = [];
  for (const shipment of input.shipments) {
    for (const category of LOGISTICS_CHARGE_CATEGORIES) {
      if (category === 'SHIPPING_FEE' && input.calculation.input.isSfCollect) continue;
      const businessKey = logisticsBusinessKey(shipment.sequence, category);
      const suggestion = suggestions.get(businessKey)!;
      const charge = chargeByKey.get(businessKey);
      const confirmed = charge && isAdminConfirmedCharge(charge) ? charge : null;
      const agreed = confirmed !== null && isAgreedCharge(confirmed);
      const unchanged = !input.changedShipmentIds.has(shipment.id);
      if (confirmed && (unchanged ? agreed || !suggestion.pending : agreed && !suggestion.pending && sameMoney(suggestion.amount, confirmed.amount))) {
        preservedKeys.add(businessKey);
        preservedDifference = preservedDifference.plus(confirmed.amount.toString()).minus(suggestion.amount ?? 0);
        continue;
      }
      if (!suggestion.pending && !agreed) continue;
      reviews.push({
        businessKey, categoryCode: category, shipmentId: shipment.id, shipmentKey: String(shipment.sequence),
        description: suggestion.label, errors: suggestion.errors,
        previousAmount: charge?.amount == null ? null : new Decimal(charge.amount.toString()).toFixed(2),
        previousReason: charge?.overrideReason?.trim() || null,
        suggestedAmount: suggestion.pending ? null : suggestion.amount,
      });
    }
  }
  return { preservedKeys, preservedDifference: preservedDifference.toFixed(2), reviews };
}

/** 审核人填写和保留的金额替换自动建议后，整单物流收费相对纯引擎合计的差额。 */
export function logisticsChargeAdjustment(
  decisions: LogisticsChargeDecisions,
  resolutions: ReadonlyMap<string, { amount: string }>,
): Decimal {
  return decisions.reviews.reduce((sum, review) => {
    const resolution = resolutions.get(review.businessKey);
    return resolution ? sum.plus(resolution.amount).minus(review.suggestedAmount ?? 0) : sum;
  }, new Decimal(decisions.preservedDifference));
}

/** 已由核定金额补齐的纯引擎待定行。 */
export function settledQuoteLineCodes(decisions: LogisticsChargeDecisions, resolutions: ReadonlyMap<string, unknown>): Set<string> {
  return new Set([...decisions.preservedKeys, ...resolutions.keys()].map((businessKey) => {
    const [, shipmentKey, category] = businessKey.split(':');
    return category === 'SHIPPING_FEE' ? `SHIPPING:${shipmentKey}` : 'CARTON';
  }));
}

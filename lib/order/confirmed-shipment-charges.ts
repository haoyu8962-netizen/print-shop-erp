import Decimal from 'decimal.js';
import type { Prisma } from '../../generated/prisma/client';
import { OrderCustomerChargeStatus } from '../../generated/prisma/enums';
import { buildTrustedAdminChargePricingSnapshot, isTrustedAdminChargePricingSnapshot } from './admin-pricing-snapshot';
import { reconcileSampleWeightBasis } from './sample-weight-basis';

export type StoredShipmentCharge = Parameters<typeof isTrustedAdminChargePricingSnapshot>[1] & {
  amount: Prisma.Decimal | null;
  pricingSnapshot: unknown;
};
type ConfirmedShipmentCharge = StoredShipmentCharge & { amount: Prisma.Decimal };

/** 金额由管理员核定，或填写依据后与参考价不同；发货时不能按价目重新计算。 */
function isManuallyConfirmed(charge: StoredShipmentCharge): charge is ConfirmedShipmentCharge {
  if (charge.amount === null || charge.status === OrderCustomerChargeStatus.WAIVED || charge.status === OrderCustomerChargeStatus.PENDING_AMOUNT) return false;
  if (isTrustedAdminChargePricingSnapshot(charge.pricingSnapshot, charge)) return true;
  return Boolean(charge.overrideReason?.trim()) &&
    (charge.suggestedAmount === null || !charge.amount.equals(new Decimal(charge.suggestedAmount.toString())));
}

/** 发货请求没有另填不同金额时，返回应当沿用的核定收费。 */
export function confirmedChargeToKeep(charge: StoredShipmentCharge | undefined, submittedAmount: string | null | undefined): ConfirmedShipmentCharge | null {
  if (!charge || !isManuallyConfirmed(charge)) return null;
  return submittedAmount == null || charge.amount.equals(submittedAmount) ? charge : null;
}

type ShipmentBillingFacts = { destinationProvince: string | null; weightKg: Decimal.Value | null };

export function sameBillingFacts(confirmed: ShipmentBillingFacts, shipped: ShipmentBillingFacts): boolean {
  return (confirmed.destinationProvince?.trim() || null) === (shipped.destinationProvince?.trim() || null) &&
    confirmed.weightKg !== null && shipped.weightKg !== null && new Decimal(confirmed.weightKg).equals(shipped.weightKg);
}

/** 定稿只更新状态和确认记录；寄样快递费同时按登记重量维护首重默认标记（DECISIONS 2026-09-30）。 */
export function finalizedChargeSnapshot(
  charge: ConfirmedShipmentCharge,
  input: { status: OrderCustomerChargeStatus; actorId: string; now: Date; priceRevision: number; sampleShipping: { weightKg: string | null; sfCollect: boolean } | null },
): unknown {
  const rebuilt = isTrustedAdminChargePricingSnapshot(charge.pricingSnapshot, charge)
    ? buildTrustedAdminChargePricingSnapshot({ previous: charge.pricingSnapshot, actorId: input.actorId, now: input.now, previousPriceRevision: input.priceRevision,
        charge: { ...charge, categoryCode: charge.category.code, status: input.status } })
    : charge.pricingSnapshot;
  return input.sampleShipping && rebuilt !== null && typeof rebuilt === 'object' && !Array.isArray(rebuilt)
    ? reconcileSampleWeightBasis(charge.pricingSnapshot, rebuilt as Record<string, unknown>, input.sampleShipping)
    : rebuilt;
}

/**
 * 把金额已核定、仍标为预估的收费定稿，金额和依据不变。发货时快递费和纸箱费另按实际物流定稿，
 * 这里处理打样整单价、附加费用等其余收费（except 传入物流类别）；结算时处理全部收费。
 */
export async function finalizeEstimatedChargesInTx(
  tx: Prisma.TransactionClient,
  input: { orderId: string; actorId: string; now: Date; except?: readonly string[] },
): Promise<void> {
  const charges = await tx.orderCustomerCharge.findMany({
    where: {
      orderId: input.orderId, status: OrderCustomerChargeStatus.ESTIMATED, amount: { not: null },
      ...(input.except ? { category: { code: { notIn: [...input.except] } } } : {}),
    },
    include: { category: { select: { code: true } }, order: { select: { priceRevision: true } } },
    orderBy: { id: 'asc' },
  });
  for (const { order, ...charge } of charges) {
    if (charge.amount === null) continue;
    const snapshot = finalizedChargeSnapshot({ ...charge, amount: charge.amount }, {
      status: OrderCustomerChargeStatus.FINAL, actorId: input.actorId, now: input.now, priceRevision: order.priceRevision, sampleShipping: null,
    });
    await tx.orderCustomerCharge.update({
      where: { id: charge.id },
      data: {
        status: OrderCustomerChargeStatus.FINAL, finalizedById: input.actorId, finalizedAt: input.now,
        ...(snapshot !== null ? { pricingSnapshot: snapshot as Prisma.InputJsonObject } : {}),
      },
    });
  }
}

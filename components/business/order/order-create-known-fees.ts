import { sumCreateKnownAmounts } from '@/lib/order/admin-create-price';
import type { ExternalOrderChargeQuote } from '@/lib/price/external-order-charges';
import type { OrderFormBRailLogistics } from './order-create-fee-types';

/** 一类费用中只有一部分已核出时，返回已核部分之和；全部已核或全部待核时为空。 */
export function partlyKnownAmount(
  amounts: readonly (string | null)[],
): string | null {
  const known = amounts.filter((amount) => amount !== null);
  return known.length > 0 && known.length < amounts.length
    ? sumCreateKnownAmounts(known)
    : null;
}

/** 多个地址寄付时逐个地址列出运费，待核的地址不影响其他地址已核出的金额。 */
export function shippingFeesByAddress(
  quote: Pick<ExternalOrderChargeQuote, 'shipments'> | undefined,
): Pick<OrderFormBRailLogistics, 'addresses' | 'knownShippingAmount'> {
  const shipments = quote?.shipments ?? [];
  if (
    shipments.length < 2 ||
    shipments.every(({ shipping }) => shipping.waived)
  )
    return { addresses: [], knownShippingAmount: null };
  const addresses = shipments.map(({ shipmentKey, shipping }, index) => {
    const { province, billableWeightKg } = shipping.basis;
    return {
      key: shipmentKey,
      label: [
        `地址 ${index + 1}`,
        province || '省份待确认',
        ...(billableWeightKg == null ? [] : [`${billableWeightKg}kg`]),
      ].join(' · '),
      status: shipping.complete
        ? ('complete' as const)
        : province
          ? ('incomplete' as const)
          : ('missing' as const),
      amount: shipping.complete ? shipping.amount : null,
    };
  });
  return {
    addresses,
    knownShippingAmount: partlyKnownAmount(
      addresses.map(({ amount }) => amount),
    ),
  };
}

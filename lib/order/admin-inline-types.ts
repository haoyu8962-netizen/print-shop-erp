import type { ShipmentInput } from '@/lib/order/shipping-fields';

/** Only populated by the administrator's individual-order read. */
export type AdminOrderInlineOperationsData = {
  /** 生产前核价、核对物流费用，或前往工单详情编辑全部收费。 */
  pricing: 'factory' | 'fulfillment' | 'fees' | null;
  shipping: {
    expectedRevision: number;
    expectedEditVersion: number;
    expectedWorkOrderVersion: number;
    expectedPriceRevision: number;
    shipments: ShipmentInput[];
    isExternalSales: boolean;
    isSfCollect: boolean;
  } | null;
  fulfillment: {
    currentValue: boolean;
    isPricingPending: boolean;
    shipments: Array<{
      id: string;
      sequence: number;
      destinationProvince: string | null;
      weightKg: string | null;
    }>;
  } | null;
};

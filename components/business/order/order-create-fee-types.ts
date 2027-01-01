export type OrderFormBQuoteStatus =
  | 'missing'
  | 'loading'
  | 'stale'
  | 'error'
  | 'incomplete'
  | 'complete';

export type OrderFormBRailQuoteItem = {
  key: string;
  design?: { key: string; label: string };
  specificationLabel?: string;
  /** 款式图号；未提供时按顺序编号。 */
  fig?: number;
  label: string;
  status: OrderFormBQuoteStatus;
  amount: string | null;
  components: Array<{ label: string; amount: string }>;
  message?: string | null;
  pricingSource?: 'AUTO' | 'ADMIN';
};

export type OrderFormBRailLogistics = {
  status: OrderFormBQuoteStatus;
  shippingAmount: string | null;
  packagingAmount: string | null;
  totalAmount: string | null;
  /** 只有部分地址待核时，其余地址的运费之和。 */
  knownShippingAmount?: string | null;
  /** 多个地址寄付时逐个地址的运费。 */
  addresses?: Array<{
    key: string;
    label: string;
    status: OrderFormBQuoteStatus;
    amount: string | null;
  }>;
  shippingLabel?: string;
  packagingLabel?: string;
  message?: string | null;
};

export type ExternalSalesPackagingQuote = {
  status: OrderFormBQuoteStatus;
  amount: string | null;
  /** 只有部分包装组待核时，其余包装组的金额之和。 */
  knownAmount?: string | null;
  label?: string;
  message?: string | null;
  pricingSource?: 'AUTO' | 'ADMIN' | 'MIXED';
};

export type OrderFormBRailPlateFee = {
  status: 'PENDING';
  amount: null;
  displayAmount: '待定';
  label: string;
};

export type OrderFormBRailTotalSemantics = 'COMPLETE' | 'EXCLUDES_MANUAL_ITEMS';

export type OrderFormBRailProps = {
  itemCount: number;
  quoteItems: readonly OrderFormBRailQuoteItem[];
  packaging: ExternalSalesPackagingQuote;
  logistics: OrderFormBRailLogistics | null;
  usesExternalSalesPricing: boolean;
  allowSaveDraft?: boolean;
  allowEditFees?: boolean;
  settlementLabel: string;
  knownTotal?: string | null;
  totalSemantics?: OrderFormBRailTotalSemantics;
  plateFee?: OrderFormBRailPlateFee | null;
  gaps: readonly string[];
  busy: boolean;
  onAttemptSubmit: (intent: 'draft' | 'submit') => void;
  onItemClick?: (key: string) => void;
  onGapClick?: (index: number) => void;
};

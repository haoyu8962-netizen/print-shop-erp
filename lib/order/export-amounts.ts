import Decimal from 'decimal.js';
import type { Prisma } from '../../generated/prisma/client';
import { OrderItemQuoteDisposition, OrderPricingStatus, OrderStatus } from '../../generated/prisma/enums';
import { xlsxDecimal, type XlsxCellValue } from '../export/xlsx';
import { currentCustomerFee, hasIncompleteCustomerFee, isUnquotedDraft } from './current-customer-fee';
import { CUSTOMER_FEE_SOURCE_LABELS } from './customer-fee';
import { isItemAmountUnknown, packagingHasUnknownAmount } from './detail-amounts';

/** 工单导出判断当前金额所需的字段，与工单列表同一口径。 */
export const ORDER_FEE_SELECT = {
  status: true,
  settlementType: true,
  pricingStatus: true,
  totalAmount: true,
  quotedFee: true,
  confirmedFee: true,
  settledFee: true,
  quotedFeeCompleteness: true,
  items: { select: { quoteDisposition: true } },
  customerCharges: { select: { status: true } },
} as const;

type FeeRow = Prisma.OrderGetPayload<{ select: typeof ORDER_FEE_SELECT }>;

export const PRICING_STATUS_LABELS: Record<string, string> = {
  LEGACY_CONFIRMED: '历史已确认',
  AUTO_CONFIRMED: '自动价已确认',
  PENDING_ADMIN_CONFIRMATION: '待管理员终审',
  ADMIN_CONFIRMED: '管理员终价已确认',
};

function money(value: { toString(): string }) {
  return xlsxDecimal(new Decimal(value.toString()).toFixed(2));
}

/**
 * 工单总额、当前金额、金额依据、已知金额、核价状态五列。费用未定时总额与当前金额留空，
 * 已核定的部分写在已知金额；已确认的零元照常写出。
 */
export function orderAmountCells(row: FeeRow): XlsxCellValue[] {
  const fee = currentCustomerFee(row);
  if (fee.source === 'PENDING' || fee.source === 'INCOMPLETE') {
    const known = hasIncompleteCustomerFee(row) && row.quotedFee !== null ? money(row.quotedFee) : null;
    const state = isUnquotedDraft(row) ? '未报价' : fee.source === 'PENDING' ? '待核价' : '报价不完整';
    return [null, null, null, known, state];
  }
  const basis = CUSTOMER_FEE_SOURCE_LABELS[fee.source];
  return [
    money(row.totalAmount),
    xlsxDecimal(fee.amount!),
    fee.estimated && fee.source !== 'QUOTED' ? `${basis}（含暂估费用）` : basis,
    null,
    PRICING_STATUS_LABELS[row.pricingStatus] ?? row.pricingStatus,
  ];
}

type PricedCellState = '未报价' | '待核价' | '已定价';

/** 本批工单中还没有任何报价的草稿；其款式与包装保存的金额只是默认值。 */
export async function loadUnquotedDraftIds(tx: Prisma.TransactionClient, orderIds: readonly string[]): Promise<Set<string>> {
  const drafts = await tx.order.findMany({
    where: { id: { in: [...orderIds] }, status: OrderStatus.DRAFT },
    select: { id: true, status: true, quotedFee: true, confirmedFee: true, settledFee: true },
  });
  return new Set(drafts.filter(isUnquotedDraft).map((order) => order.id));
}

/** 核对管理员核价记录是否仍与款式一致所需的字段。 */
const ITEM_PRICING_FACTS_SELECT = {
  id: true, orderId: true, productId: true, pricingRoute: true, craft: true, productStructure: true, plateGroupId: true,
  pricingGroup: true, manualQuoteReason: true, specification: true, actualWidthMm: true, customSizeRequested: true,
  actualHeightMm: true, paperType: true, paperWeightGsm: true, quantity: true, pack: true, crafts: true,
  frontFoilColors: true, backFoilColors: true, foilColors: true, foilTechnique: true, hasLocalFoil: true, lamination: true,
  printColors: true, printColorsKnown: true, isDoubleSided: true, isDoubleColor: true, quoteDisposition: true,
  unitPrice: true, fixedFee: true, subtotal: true, priceOverrideReason: true, pricingSnapshot: true,
} as const satisfies Prisma.OrderItemSelect;

async function findUnknownAmountItems(tx: Prisma.TransactionClient, where: Prisma.OrderItemWhereInput) {
  const items = await tx.orderItem.findMany({
    where: { ...where, quoteDisposition: OrderItemQuoteDisposition.MANUAL_PRICING_REQUIRED },
    select: ITEM_PRICING_FACTS_SELECT,
  });
  return items.filter(isItemAmountUnknown);
}

async function findUnknownAmountPackagingGroups(tx: Prisma.TransactionClient, where: Prisma.OrderPackagingGroupWhereInput) {
  const groups = await tx.orderPackagingGroup.findMany({
    where,
    select: {
      id: true, orderId: true, mode: true, actualBagCount: true, unitPrice: true, subtotal: true,
      priceOverrideReason: true, pricingSnapshot: true,
      lines: { select: { unitsPerBag: true, orderItem: { select: { id: true } } } },
    },
  });
  return groups.filter((group) => packagingHasUnknownAmount(group.orderId, group));
}

/** 本批须由管理员核价、尚未核定的款式。只读这些款式的报价记录。 */
export async function loadUnknownItemAmountIds(tx: Prisma.TransactionClient, orderIds: readonly string[]): Promise<Set<string>> {
  return new Set((await findUnknownAmountItems(tx, { orderId: { in: [...orderIds] } })).map((item) => item.id));
}

/** 本批金额尚未核定的包装组。 */
export async function loadUnknownPackagingAmountIds(tx: Prisma.TransactionClient, orderIds: readonly string[]): Promise<Set<string>> {
  return new Set((await findUnknownAmountPackagingGroups(tx, { orderId: { in: [...orderIds] } })).map((group) => group.id));
}

/** 加工费（含入袋）尚未全部核定的待核价工单；只有运费、制版费等其他收费待核的不在其中。 */
export async function loadUnknownProcessingOrderIds(tx: Prisma.TransactionClient, where: Prisma.OrderWhereInput): Promise<Set<string>> {
  const order: Prisma.OrderWhereInput = {
    AND: [where, { pricingStatus: OrderPricingStatus.PENDING_ADMIN_CONFIRMATION, confirmedFee: null, settledFee: null }],
  };
  const items = await findUnknownAmountItems(tx, { order });
  const groups = await findUnknownAmountPackagingGroups(tx, { order });
  return new Set([...items, ...groups].map((row) => row.orderId));
}

export function pricedCellState(unquotedDraft: boolean, unknown: boolean): PricedCellState {
  return unquotedDraft ? '未报价' : unknown ? '待核价' : '已定价';
}

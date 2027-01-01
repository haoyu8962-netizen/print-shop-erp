import { z } from 'zod';
import { OrderPackagingMode } from '@/generated/prisma/enums';
import { formatMoney } from '@/lib/dashboard/format';
import { formatUnitPrice } from '@/lib/format/unit-price';
import { packagingUnit } from './packaging-mode';

/** Project both stored change protocols without mutating audit JSON. */
export function orderChangeDisplayFields(change: Record<string, unknown>): Record<string, unknown> {
  const target = change.targetBlankIdentity;
  if (!target || typeof target !== 'object' || Array.isArray(target)) return change;
  const identity = target as Record<string, unknown>;
  if (typeof identity.specification !== 'string') return change;
  return { ...change, specification: identity.specification };
}

const packagingChangeValues = {
  mode: z.enum(OrderPackagingMode),
  before: z.number().int().nonnegative(),
  after: z.number().int().nonnegative(),
};
const packagingChangesSchema = z.object({
  items: z.array(z.object({ itemId: z.string(), ...packagingChangeValues })),
  groups: z.array(z.object({ groupId: z.string(), sequence: z.number().int(), ...packagingChangeValues })),
});

/** 申请涉及的包装变化：各款每袋（盒）数量，以及各包装组的袋（盒）数。只供核对和留痕，批准时重新计算。 */
export type OrderPackagingChanges = z.infer<typeof packagingChangesSchema>;

/** 申请没有填写每袋（盒）数量且袋（盒）数不变时返回 null。`bagCounts` 为改后重新计算的袋（盒）数，未能算出的组不列。 */
export function collectPackagingChanges(
  groups: readonly {
    id: string;
    sequence: number;
    mode: OrderPackagingMode;
    actualBagCount: number;
    lines: readonly { orderItemId: string; unitsPerBag: number }[];
  }[],
  unitsByItem: ReadonlyMap<string, number>,
  bagCounts: ReadonlyMap<string, number | null>,
): OrderPackagingChanges | null {
  const items = groups.flatMap((group) => group.lines.flatMap((line) => {
    const after = unitsByItem.get(line.orderItemId);
    return after === undefined || after === line.unitsPerBag
      ? [] : [{ itemId: line.orderItemId, mode: group.mode, before: line.unitsPerBag, after }];
  }));
  const changedGroups = groups.flatMap((group) => {
    const after = bagCounts.get(group.id);
    return after === undefined || after === null || after === group.actualBagCount
      ? [] : [{ groupId: group.id, sequence: group.sequence, mode: group.mode, before: group.actualBagCount, after }];
  });
  return unitsByItem.size + changedGroups.length > 0 ? { items, groups: changedGroups } : null;
}

export function readPackagingChanges(proposedChanges: unknown): OrderPackagingChanges | null {
  const value = (proposedChanges as { packaging?: unknown } | null)?.packaging;
  const parsed = packagingChangesSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

type ChangeText = { label: string; before: string; after: string };

/** 指定款式的每袋（盒）数量变化；没有变化时为 null。 */
export function itemPackagingChangeText(packaging: OrderPackagingChanges | null | undefined, itemId: string): ChangeText | null {
  const change = packaging?.items.find((item) => item.itemId === itemId);
  if (!change) return null;
  return {
    label: `每${packagingUnit(change.mode)}数量`,
    before: `${change.before.toLocaleString('zh-CN')} 个`,
    after: `${change.after.toLocaleString('zh-CN')} 个`,
  };
}

/** 各包装组的袋（盒）数变化；只有一组变化时不标组号。 */
export function groupPackagingChangeTexts(packaging: OrderPackagingChanges | null | undefined): (ChangeText & { groupId: string })[] {
  const groups = packaging?.groups ?? [];
  return groups.map((group) => {
    const unit = packagingUnit(group.mode);
    return {
      groupId: group.groupId,
      label: `${groups.length > 1 ? `包装 ${group.sequence} · ` : ''}${unit}数`,
      before: `${group.before.toLocaleString('zh-CN')} ${unit}`,
      after: `${group.after.toLocaleString('zh-CN')} ${unit}`,
    };
  });
}

/** 待办摘要用的袋（盒）数变化，每组一句。 */
export function packagingCountSummaries(proposedChanges: unknown): string[] {
  return groupPackagingChangeTexts(readPackagingChanges(proposedChanges))
    .map((change) => `${change.label} ${change.before} → ${change.after}`);
}

/** 申请中某款的每袋（盒）数量变化。早期申请没有记录包装变化，改用当时保存的款式资料。 */
export function proposedPackText(proposedChanges: unknown, change: Record<string, unknown>, recordedBefore: unknown): ChangeText | null {
  const recorded = readPackagingChanges(proposedChanges);
  if (recorded) return typeof change.itemId === 'string' ? itemPackagingChangeText(recorded, change.itemId) : null;
  if (typeof change.pack !== 'number' || change.pack === recordedBefore) return null;
  return {
    label: '每袋数量',
    before: typeof recordedBefore === 'number' ? `${recordedBefore.toLocaleString('zh-CN')} 个` : '未记录',
    after: `${change.pack.toLocaleString('zh-CN')} 个`,
  };
}

/** 分货变化的地址不再沿用登记重量，批准和保存前都要说明。 */
export function clearedWeightText(row: { shipmentSequence: number; weightKg: string }): string {
  return `地址 ${row.shipmentSequence} 的分货有变化，原登记重量 ${row.weightKg} kg 不再使用，发货前须重新登记。`;
}

type PendingChargeIdentity = { categoryCode: 'SHIPPING_FEE' | 'PACKING_MATERIAL'; shipmentSequence: number };

/** 待填写收费的简称，例如“第 2 票运费”。 */
export function pendingChargeLabel(charge: PendingChargeIdentity): string {
  return `第 ${charge.shipmentSequence} 票${charge.categoryCode === 'SHIPPING_FEE' ? '运费' : '纸箱费'}`;
}

/** 一组待填写收费的统称：全部是快递费时称运费，否则称收费。 */
export function pendingChargeNoun(charges: readonly Pick<PendingChargeIdentity, 'categoryCode'>[]): string {
  return charges.every((charge) => charge.categoryCode === 'SHIPPING_FEE') ? '运费' : '收费';
}

/** 待审核人填写的内容统称：只有款式时称单价，只有收费时按收费称呼，两者都有时称费用。 */
export function pendingPriceNoun(preview: { pendingCharges: readonly Pick<PendingChargeIdentity, 'categoryCode'>[]; pendingItemPrices: readonly unknown[] }): string {
  if (preview.pendingItemPrices.length === 0) return pendingChargeNoun(preview.pendingCharges);
  return preview.pendingCharges.length === 0 ? '单价' : '费用';
}

type AmountRates = { unitPrice: string | null; fixedFee: string | null };
type AmountChange = {
  label: string; before: string | null; after: string | null; confirmed: boolean; reason: string | null;
  rates?: { before: AmountRates; after: AmountRates } | null;
};

/** 金额后的括号内列出单价、固定费用和依据；没有金额或单价时写待核定。 */
function amountText(amount: string | null, rates: AmountRates | undefined, hasFixedFee: boolean, reason?: string | null): string {
  const details = [
    rates ? `单价 ${rates.unitPrice === null ? '待核定' : formatUnitPrice(rates.unitPrice)}` : null,
    rates && hasFixedFee ? `固定费用 ${rates.fixedFee === null ? '待核定' : formatMoney(rates.fixedFee)}` : null,
  ].filter((text) => text !== null).join('，');
  const notes = [details, reason].filter(Boolean).join('；');
  return `${amount === null ? '待核定' : formatMoney(amount)}${notes ? `（${notes}）` : ''}`;
}

/** 一项金额变化的前后金额；核定单价或固定费用被替换时一并列出。 */
export function amountChangeValues(change: AmountChange): { label: string; old: string; new: string } {
  const hasFixedFee = change.rates?.before.fixedFee != null;
  return { label: change.label, old: amountText(change.before, change.rates?.before, hasFixedFee), new: amountText(change.after, change.rates?.after, hasFixedFee) };
}

/** 不再沿用的管理员核定金额，逐项说明原金额、依据和新金额。 */
export function replacedConfirmedAmountTexts(changes: readonly AmountChange[], action: '批准' | '保存'): string[] {
  return changes.filter((change) => change.confirmed).map((change) => {
    const old = amountText(change.before, change.rates?.before, change.rates?.before.fixedFee != null, change.reason);
    return `${change.label}原为人工核定 ${old}，${action}后改为 ${amountChangeValues(change).new}。`;
  });
}

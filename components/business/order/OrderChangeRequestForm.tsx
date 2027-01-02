'use client';

import { hasSameFoilColors } from '@/lib/order/foil-colors';
import { orderItemFigure } from '@/lib/order/item-figure';

import {
  useMemo,
  useState,
  useTransition,
} from 'react';
import type { FormEvent } from 'react';
import Link from 'next/link';
import type { OrderItemPricingRoute } from '@/generated/prisma/enums';
import { createOrderChangeRequestAction } from '@/actions/order';
import type { CreateOrderChangeRequestMutationResult } from '@/actions/order.types';
import { Button } from '@/components/ui/button';
import { Textarea } from '@/components/ui/textarea';
import { NativeSelect } from '@/components/ui/native-select';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { reloginLink, toStatusError, useRecoverableActionState } from '@/components/ui-business';
import { resolveOrderItemFoilSides } from '@/lib/order/pricing-route';
import {
  listOrderChangeSpecificationOptions,
  type OrderChangeCatalogProduct,
} from '@/lib/order/change-request-catalog-identity';
import { externalPriceBusinessText } from '@/lib/price/external-price-display';
import { isPlainColorPrint, OrderItemFoilSidePicker } from './OrderFoilColorPicker';

type ItemOption = {
  id: string;
  sequence: number;
  fig: number | null;
  name: string;
  quantity: number;
  pack?: number | null;
  packagingEditable?: boolean;
  productId: string | null;
  pricingRoute: OrderItemPricingRoute;
  specification: string | null;
  paperType: string | null;
  paperWeightGsm: number | null;
  frontFoilColors?: string[];
  backFoilColors?: string[];
  foilColors: string[];
  isDoubleSided?: boolean;
};

type EditableItem = {
  selected: boolean;
  /** Submitted value; keep the imported matcher text until the user edits it. */
  name: string;
  displayName: string;
  quantity: number;
  pack: string;
  targetProductId: string | null;
  specification: string;
  specificationSelectionKey: string;
  displaySpecification: string;
  frontFoilColors: string[];
  backFoilColors: string[];
};

type OrderItemChangePayload = {
  operation: 'UPDATE';
  itemId: string;
  pack?: number;
  name: string;
  quantity: number;
  targetProductId?: string;
  targetBlankIdentity?: { paperType: string; paperWeightGsm: number; specification: string };
  specification?: string;
  frontFoilColors?: string[];
  backFoilColors?: string[];
};

type Props = {
  orderId: string;
  expectedRevision: number;
  expectedWorkOrderVersion: number;
  items: ItemOption[];
  catalogProducts: OrderChangeCatalogProduct[];
  promisedDate?: string | null;
  /** 目录中可选的烫金颜色。 */
  foilColorNames?: readonly string[];
  /** 已有地址发货，或寄样品、打样：只能申请修改交期，不提供款式 / 数量修改（服务端同样拒绝）。 */
  dueDateOnly?: boolean;
  /** 寄样品或打样：说明改款须新建工单。 */
  sampleOrder?: boolean;
};

function ChangeScopeHint({ hasItems, dueDateOnly, sampleOrder }: { hasItems: boolean; dueDateOnly: boolean; sampleOrder: boolean }) {
  if (hasItems) return '选择要修改的款式';
  if (sampleOrder) return <>寄样品和打样不能申请修改款式，这里只能申请调整交期。需要更换数量、规格或颜色时，请<NewOrderLink />。</>;
  return dueDateOnly ? '工单已有地址发货，本次只能申请调整交期。' : '未记录款式，本次可申请调整交期。';
}

function NewOrderLink() {
  return (
    <Link href="/orders/new" className="mx-1 underline underline-offset-2">
      新建工单
    </Link>
  );
}

export function orderChangeRequestDraftIdentity({
  orderId,
  expectedRevision,
  expectedWorkOrderVersion,
  items,
  catalogProducts,
  promisedDate = null,
  dueDateOnly = false,
}: Pick<
  Props,
  | 'orderId'
  | 'expectedRevision'
  | 'expectedWorkOrderVersion'
  | 'items'
  | 'catalogProducts'
  | 'promisedDate'
  | 'dueDateOnly'
>): string {
  const catalogFacts = catalogProducts
    .map((product) => ({
      id: product.id,
      category: product.category,
      specification: product.specification,
      paperType: product.paperType,
      weight: product.weight,
      isActive: product.isActive,
      paperMaterialId: product.paperMaterialId ?? null,
      linkedPaper: product.linkedPaper
        ? {
            isActive: product.linkedPaper.isActive,
            outOfStock: product.linkedPaper.outOfStock,
          }
        : null,
    }))
    .sort((left, right) => {
      const leftKey = JSON.stringify(left);
      const rightKey = JSON.stringify(right);
      return leftKey < rightKey ? -1 : leftKey > rightKey ? 1 : 0;
    });

  return JSON.stringify({
    orderId,
    expectedRevision,
    expectedWorkOrderVersion,
    promisedDate,
    dueDateOnly,
    items: items.map((item) => ({
      id: item.id,
      sequence: item.sequence,
      name: item.name,
      quantity: item.quantity,
      pack: item.pack ?? null,
      packagingEditable: item.packagingEditable ?? false,
      productId: item.productId,
      pricingRoute: item.pricingRoute,
      specification: item.specification,
      paperType: item.paperType,
      paperWeightGsm: item.paperWeightGsm,
      frontFoilColors: item.frontFoilColors ?? [],
      backFoilColors: item.backFoilColors ?? [],
      foilColors: item.foilColors,
      isDoubleSided: item.isDoubleSided ?? false,
    })),
    catalogProducts: catalogFacts,
  });
}

const MODIFY_KINDS = [
  ['QTY', '数量'],
  ['DUE_DATE', '交期'],
  ['CRAFT_PAPER', '工艺 / 纸张'],
  ['OTHER', '其他'],
] as const;

type ModifyKind = (typeof MODIFY_KINDS)[number][0];

export function buildOrderChangeRequestPayload({
  orderId,
  expectedRevision,
  expectedWorkOrderVersion,
  idempotencyKey,
  modifyKind,
  reason,
  items,
  promisedDate,
}: {
  orderId: string;
  expectedRevision: number;
  expectedWorkOrderVersion: number;
  idempotencyKey: string;
  modifyKind: ModifyKind;
  reason: string;
  items: OrderItemChangePayload[];
  promisedDate?: string | null;
}) {
  return {
    orderId,
    expectedRevision,
    expectedWorkOrderVersion,
    idempotencyKey,
    ...(promisedDate !== undefined ? { promisedDate } : {}),
    type: 'MODIFY' as const,
    modifyKind,
    reason,
    items,
  };
}

function hasFoilColorChange(item: ItemOption, editableItem: EditableItem): boolean {
  const saved = resolveOrderItemFoilSides(item);
  return !hasSameFoilColors(editableItem.frontFoilColors, saved.frontFoilColors) ||
    !hasSameFoilColors(editableItem.backFoilColors, saved.backFoilColors);
}

export function createOrderChangeEditableItem(
  item: ItemOption,
  catalogProducts: readonly OrderChangeCatalogProduct[] = [],
): EditableItem {
  const specification = item.specification ?? '';
  const foilSides = resolveOrderItemFoilSides(item);
  const currentOption = listOrderChangeSpecificationOptions({
    sourceItem: item,
    products: catalogProducts,
  }).find(
    (option) =>
      option.productId === item.productId &&
      option.specification === specification,
  );
  return {
    selected: false,
    name: item.name,
    displayName: externalPriceBusinessText(item.name),
    quantity: item.quantity,
    pack: item.pack == null ? '' : String(item.pack),
    targetProductId: item.productId,
    specification,
    specificationSelectionKey: currentOption?.selectionKey ?? '',
    displaySpecification: specification
      ? externalPriceBusinessText(specification)
      : '',
    frontFoilColors: [...new Set(foilSides.frontFoilColors)],
    backFoilColors: [...new Set(foilSides.backFoilColors)],
  };
}

export function hasOrderItemSemanticChange(
  item: ItemOption,
  editableItem: EditableItem,
): boolean {
  return (
    editableItem.name.trim() !== item.name.trim() ||
    editableItem.quantity !== item.quantity ||
    (Boolean(item.packagingEditable) && editableItem.pack !== (item.pack == null ? '' : String(item.pack))) ||
    editableItem.targetProductId !== item.productId ||
    editableItem.specification !== (item.specification ?? '') ||
    hasFoilColorChange(item, editableItem)
  );
}

export function buildSelectedOrderItemChanges(
  items: ItemOption[],
  editable: Record<string, EditableItem>,
): OrderItemChangePayload[] {
  return items.flatMap((item) => {
    const current = editable[item.id];
    if (
      !current?.selected ||
      !hasOrderItemSemanticChange(item, current)
    ) {
      return [];
    }
    const specificationChanged =
      current.targetProductId !== item.productId ||
      current.specification !== (item.specification ?? '');
    const targetProductId = current.targetProductId;
    const { frontFoilColors, backFoilColors } = current;
    if (
      specificationChanged &&
      ((!targetProductId && item.pricingRoute !== 'STOCK_BLANK') || !current.specification.trim())
    ) {
      return [];
    }
    return [
      {
        operation: 'UPDATE' as const,
        itemId: item.id,
        name: current.name,
        quantity: current.quantity,
        ...(item.packagingEditable && current.pack !== (item.pack == null ? '' : String(item.pack))
          ? { pack: Number(current.pack) } : {}),
        ...(specificationChanged && item.pricingRoute === 'STOCK_BLANK'
          ? { targetBlankIdentity: { paperType: item.paperType ?? '', paperWeightGsm: item.paperWeightGsm ?? 0, specification: current.specification } }
          : specificationChanged && targetProductId ? {
              targetProductId,
              specification: current.specification,
            }
          : {}),
        ...(hasFoilColorChange(item, current) ? { frontFoilColors, backFoilColors } : {}),
      },
    ];
  });
}

function StateMessage({
  state,
}: {
  state: CreateOrderChangeRequestMutationResult | null;
}) {
  if (!state || state.status === 'success') return null;
  const message =
    state.status === 'error'
      ? state.message
      : Object.values(state.fieldErrors).flat()[0] ?? '请检查申请内容';
  return (
    <p role="alert" className="text-sm text-destructive">
      {message}{reloginLink(message)}
    </p>
  );
}

function FoilColorFields({
  item,
  current,
  catalog,
  disabled,
  updateItem,
}: {
  item: ItemOption;
  current: EditableItem;
  catalog: readonly string[];
  disabled: boolean;
  updateItem: (itemId: string, patch: Partial<EditableItem>) => void;
}) {
  const sides = resolveOrderItemFoilSides(item);
  const picker = {
    pricingRoute: item.pricingRoute,
    saved: { front: sides.frontFoilColors, back: sides.backFoilColors },
    selected: { front: current.frontFoilColors, back: current.backFoilColors },
    catalog,
    disabled,
  };
  return (
    <>
      <div className="min-w-0 space-y-1 text-sm">
        <span>正面烫金颜色</span>
        <OrderItemFoilSidePicker
          {...picker}
          side="front"
          label={`款式 ${orderItemFigure(item)} 正面烫金`}
          onChange={(frontFoilColors) => updateItem(item.id, { frontFoilColors })}
        />
      </div>
      <div className="min-w-0 space-y-1 text-sm">
        <span>反面烫金颜色</span>
        <OrderItemFoilSidePicker
          {...picker}
          side="back"
          label={`款式 ${orderItemFigure(item)} 反面烫金`}
          onChange={(backFoilColors) => updateItem(item.id, { backFoilColors })}
        />
      </div>
      {isPlainColorPrint(item.pricingRoute, picker.saved) ? (
        <p className="text-xs text-muted-foreground lg:col-span-2">
          纯彩印不含烫金；如需新增烫金工艺，请新建对应工单。
        </p>
      ) : null}
    </>
  );
}

function ExistingOrderItemChanges({
  catalogProducts,
  editable,
  items,
  pending,
  updateItem,
  foilColorNames = [],
}: {
  catalogProducts: readonly OrderChangeCatalogProduct[];
  editable: Record<string, EditableItem>;
  items: ItemOption[];
  pending: boolean;
  updateItem: (itemId: string, patch: Partial<EditableItem>) => void;
  foilColorNames?: readonly string[];
}) {
  return (
    <fieldset className="min-w-0 space-y-3">
      <legend className="sr-only">选择并修改现有款式</legend>
      {items.map((item) => {
        const current = editable[item.id];
        const specificationOptions = listOrderChangeSpecificationOptions({
          sourceItem: item,
          products: catalogProducts,
        });
        const sourceHasCatalogOption = specificationOptions.some(
          (option) =>
            option.productId === item.productId &&
            option.specification === (item.specification ?? ''),
        );
        return (
          <div key={item.id} className="min-w-0 border-b pb-3">
            <label className="flex min-h-11 min-w-0 cursor-pointer items-start gap-1 has-[[data-disabled]]:cursor-not-allowed has-[[data-disabled]]:text-muted-foreground">
              <Checkbox
                className="-ml-3"
                checked={current.selected}
                disabled={pending}
                aria-label={`选择款式 ${orderItemFigure(item)}：${externalPriceBusinessText(item.name)}`}
                onCheckedChange={(checked) =>
                  updateItem(item.id, { selected: checked })
                }
              />
              <span className="admin-wrap-anywhere min-w-0 pt-3 leading-5 font-medium">
                #{orderItemFigure(item)} {externalPriceBusinessText(item.name)}
              </span>
            </label>
            {current.selected ? (
              <div className="grid min-w-0 grid-cols-1 gap-3 border-t pt-3 lg:grid-cols-2">
                <label className="min-w-0 space-y-1 text-sm">
                  <span>款式名称</span>
                  <Input
                    value={current.displayName}
                    maxLength={64}
                    required
                    disabled={pending}
                    onChange={(event) =>
                      updateItem(item.id, {
                        name: event.target.value,
                        displayName: event.target.value,
                      })
                    }
                  />
                </label>
                <label className="min-w-0 space-y-1 text-sm">
                  <span>数量</span>
                  <Input
                    type="number"
                    min={1}
                    step={1}
                    value={current.quantity}
                    required
                    disabled={pending}
                    onChange={(event) =>
                      updateItem(item.id, {
                        quantity: Number(event.target.value),
                      })
                    }
                  />
                </label>
                {item.packagingEditable ? (
                  <label className="min-w-0 space-y-1 text-sm">
                    <span>每袋数量</span>
                    <Input type="number" min={1} max={9999999} step={1}
                      required value={current.pack} disabled={pending}
                      onChange={(event) => updateItem(item.id, { pack: event.target.value })} />
                  </label>
                ) : null}
                <label className="min-w-0 space-y-1 text-sm">
                  <span>规格</span>
                  <NativeSelect
                    value={current.specificationSelectionKey}
                    disabled={pending || specificationOptions.length === 0}
                    onChange={(event) => {
                      const selected = specificationOptions.find(
                        (option) => option.selectionKey === event.target.value,
                      );
                      if (!selected) {
                        updateItem(item.id, {
                          targetProductId: item.productId,
                          specification: item.specification ?? '',
                          specificationSelectionKey: '',
                          displaySpecification: item.specification
                            ? externalPriceBusinessText(item.specification)
                            : '',
                        });
                        return;
                      }
                      updateItem(item.id, {
                        targetProductId: selected.productId,
                        specification: selected.specification,
                        specificationSelectionKey: selected.selectionKey,
                        displaySpecification: externalPriceBusinessText(
                          selected.specification,
                        ),
                      });
                    }}
                    className="w-full min-w-0"
                  >
                    {!sourceHasCatalogOption ? (
                      <option value="">
                        {current.specificationSelectionKey
                          ? '选择目录规格'
                          : current.displaySpecification || '原规格'}
                      </option>
                    ) : null}
                    {specificationOptions.map((option) => (
                      <option
                        key={option.selectionKey}
                        value={option.selectionKey}
                      >
                        {externalPriceBusinessText(option.specification)}
                      </option>
                    ))}
                  </NativeSelect>
                </label>
                <FoilColorFields
                  item={item}
                  current={current}
                  catalog={foilColorNames}
                  disabled={pending}
                  updateItem={updateItem}
                />
              </div>
            ) : null}
          </div>
        );
      })}
    </fieldset>
  );
}

export function OrderChangeRequestForm(props: Props) {
  return (
    <OrderChangeRequestDraftForm
      key={orderChangeRequestDraftIdentity(props)}
      {...props}
    />
  );
}

function OrderChangeReasonFields({ modifyKind, setModifyKind, reason, setReason, pending, dueDate, setDueDate, hasItems }: {
  hasItems: boolean;
  dueDate: string;
  setDueDate: (value: string) => void;
  modifyKind: ModifyKind;
  setModifyKind: (value: ModifyKind) => void;
  reason: string;
  setReason: (value: string) => void;
  pending: boolean;
}) {
  return (
    <>
      <label className="block min-w-0 space-y-1 text-sm">
        <span className="font-medium">修改类别</span>
        <NativeSelect
          value={modifyKind}
          onChange={(event) =>
            setModifyKind(event.target.value as typeof modifyKind)
          }
          disabled={pending}
          className="w-full"
        >
          {MODIFY_KINDS.filter(([value]) => hasItems || value === 'DUE_DATE').map(([value, label]) => (
            <option key={value} value={value}>
              {label}
            </option>
          ))}
        </NativeSelect>
        <span className="block text-xs text-muted-foreground">
          收货地址通过工单资料编辑修改。
        </span>
      </label>

      {modifyKind === 'DUE_DATE' ? <label className="block min-w-0 space-y-1 text-sm">
        <span className="font-medium">新的承诺交期</span>
        <Input
          type="date"
          className="h-11 text-foreground sm:h-8"
          value={dueDate}
          onChange={(event) => setDueDate(event.target.value)}
          disabled={pending}
        />
        <span className="text-xs text-muted-foreground">留空表示清除交期，批准后生效。</span>
      </label> : null}

      <label className="block min-w-0 space-y-1 text-sm">
        <span className="font-medium">修改原因</span>
        <Textarea
          value={reason}
          onChange={(event) => setReason(event.target.value)}
          rows={3}
          maxLength={500}
          required
          disabled={pending}
          className="w-full min-w-0"
          placeholder="写明客户要求、交期影响等，方便管理员审核"
        />
      </label>
    </>
  );
}

function OrderChangeRequestDraftForm({
  foilColorNames,
  orderId,
  expectedRevision,
  expectedWorkOrderVersion,
  items,
  catalogProducts,
  promisedDate = null,
  dueDateOnly = false,
  sampleOrder = false,
}: Props) {
  const [state, action] = useRecoverableActionState<
    CreateOrderChangeRequestMutationResult,
    unknown
  >(createOrderChangeRequestAction, toStatusError);
  const [pending, startTransition] = useTransition();
  const [idempotencyKey] = useState(() => crypto.randomUUID());
  const [reason, setReason] = useState('');
  const hasItems = items.length > 0 && !dueDateOnly;
  const [modifyKind, setModifyKind] = useState<ModifyKind>(hasItems ? 'QTY' : 'DUE_DATE');
  const [dueDate, setDueDate] = useState(promisedDate ?? '');
  const dueDateChanged = modifyKind === 'DUE_DATE' && (dueDate || null) !== promisedDate;
  const [editable, setEditable] = useState<Record<string, EditableItem>>(() =>
    Object.fromEntries(
      items.map((item) => [
        item.id,
        createOrderChangeEditableItem(item, catalogProducts),
      ]),
    ),
  );

  const selectedCount = Object.values(editable).filter(
    (item) => item.selected,
  ).length;
  const selectedChanges = useMemo(
    () => buildSelectedOrderItemChanges(items, editable),
    [editable, items],
  );
  const unchangedSelectedCount = selectedCount - selectedChanges.length;
  const canSubmit = reason.trim().length > 0 && (selectedChanges.length > 0 || dueDateChanged);

  function updateItem(itemId: string, patch: Partial<EditableItem>) {
    setEditable((current) => ({
      ...current,
      [itemId]: { ...current[itemId], ...patch },
    }));
  }

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending || !canSubmit) return;
    startTransition(() =>
      action(buildOrderChangeRequestPayload({
        orderId,
        expectedRevision,
        expectedWorkOrderVersion,
        idempotencyKey,
        modifyKind,
        reason,
        items: selectedChanges,
        ...(dueDateChanged ? { promisedDate: dueDate || null } : {}),
      })),
    );
  }

  if (state?.status === 'success') {
    return (
      <div
        role="status"
        className="rounded-lg border border-success/40 bg-success/10 p-3 text-sm"
      >
        修改申请已提交，待管理员审批。
      </div>
    );
  }

  return (
    <form
      onSubmit={handleSubmit}
      aria-busy={pending}
      className="min-w-0 space-y-4"
    >
      <p className="text-xs text-muted-foreground">
        <ChangeScopeHint hasItems={hasItems} dueDateOnly={dueDateOnly} sampleOrder={sampleOrder} />
      </p>
      {hasItems ? <ExistingOrderItemChanges
        catalogProducts={catalogProducts}
        editable={editable}
        items={items}
        pending={pending}
        updateItem={updateItem}
        foilColorNames={foilColorNames}
      /> : null}
      {unchangedSelectedCount > 0 ? (
        <p
          role={selectedChanges.length === 0 ? 'alert' : 'status'}
          className={
            selectedChanges.length === 0
              ? 'text-sm text-destructive'
              : 'text-sm text-muted-foreground'
          }
        >
          {selectedChanges.length === 0
            ? '已勾选的款式内容未发生变化，请修改名称、数量、目录规格或正反面烫金颜色。'
            : `${unchangedSelectedCount} 款内容未发生变化，本次不会提交。`}
        </p>
      ) : null}

      {hasItems ? (
        <p className="text-xs text-muted-foreground">
          修改申请不能增加款式，需要增加时请
          <NewOrderLink />
          录入新款式及其包装。
        </p>
      ) : null}

      <OrderChangeReasonFields
        hasItems={hasItems}
        dueDate={dueDate}
        setDueDate={setDueDate}
        modifyKind={modifyKind}
        setModifyKind={setModifyKind}
        reason={reason}
        setReason={setReason}
        pending={pending}
      />
      <StateMessage state={state} />
      <Button type="submit" disabled={pending || !canSubmit} className="min-h-11">
        {pending
          ? '正在提交…'
          : `提交修改申请${selectedChanges.length ? `（${selectedChanges.length} 款）` : ''}`}
      </Button>
    </form>
  );
}

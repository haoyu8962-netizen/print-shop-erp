'use client';

import type { OrderCreationLifecycle, SampleOrderEditorSnapshot } from '@/components/business/order/order-creation-editor';
import { type SampleOrderFormState, type SampleOrderContext, SampleOrderForm } from '@/components/business/order/SampleOrderForm';
import { OrderPurposePicker } from '@/components/business/order/OrderPurposePicker';
import type { SampleDraftLoss } from './sample-draft';
import { useSampleWorkbenchDraft } from './useSampleWorkbenchDraft';
import { useId, useRef, useState } from 'react';
import { OrderCreationLeaveBoundary } from '@/components/business/order/order-creation-leave';
import { useRouter } from 'next/navigation';
import type { ExternalCreateOrderOptions } from '@/lib/order/create-order-options';
import type { PricingCraftIdentity } from '@/lib/order/pricing-route';
import type { ExternalSalesAccountOption } from '@/lib/order/external-sales-association';
import {
  createExternalOrderItem,
  normalizeExternalOrderItem,
  withGeneratedStyleName,
} from '@/lib/order/order-item-configuration';
import { selectOrderItem } from '@/lib/order/design-selection';
import { unavailableOrderItemSelections } from '@/lib/order/order-item-availability';
import type { OrderItemSelectionChange } from '@/lib/order/order-item-selection';
import { externalOrderCatalogCandidates } from '@/lib/order/order-item-catalog';
import { orderItemFieldOptions } from '@/components/business/order/order-item-field-options';
import {
  OrderItemCraftFields,
  OrderItemMaterialFields,
  OrderItemQuantityField,
  OrderItemProductField,
} from '@/components/business/order/order-form-b/OrderItemFields';
import { workbenchItemQuoteSchema } from '@/lib/workbench/item-quote';
import { suggestWorkbenchAmount } from '@/lib/workbench/quote';
import { saveWorkbenchTransfer } from '@/lib/workbench/order-transfer';
import { formatMoney } from '@/lib/dashboard/format';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Disclosure, DisclosureIndicator, DisclosureSummary } from '@/components/ui/disclosure';
import { Card } from '@/components/ui/card';
import { Skeleton } from '@/components/ui/skeleton';
import { ActionNotice, EmptyState } from '@/components/ui-business';
import { useWorkbenchAutoQuote } from './useWorkbenchAutoQuote';

function workbenchInputIssue(item: { productId: string | null; pricingRoute: string; paperType: string | null; specification: string | null; crafts: string[] }, valid: boolean) {
  return !item.productId && !(item.pricingRoute === 'STOCK_BLANK' && item.paperType && item.specification)
    ? '请选择可用的纸张、规格和匹配产品'
    : item.crafts.length === 0
      ? '所选工艺暂不可用，请联系管理员配置后重试'
      : !valid
        ? '请补全数量和工艺条件'
        : null;
}

type UnavailableSelections = ReturnType<typeof unavailableOrderItemSelections>;

/** 停用、缺货的材料和颜色在对应选项下方说明原因。 */
function unavailableItemErrors(issues: UnavailableSelections) {
  const message = (field: UnavailableSelections[number]['field']) => issues.find((issue) => issue.field === field)?.message;
  return {
    paper: message('paper'),
    weight: message('weight'),
    specification: message('specification'),
    foilColors: message('foil-front') ?? message('foil-back'),
  };
}

function UnavailableSelectionNotice({ issues, purpose, onReselect }: {
  issues: UnavailableSelections;
  purpose: 'STANDARD' | 'PROOF';
  onReselect: () => void;
}) {
  if (issues.length === 0) return null;
  return <ActionNotice
    className="my-4"
    tone="warning"
    title={issues[0].message}
    description={`${issues.length > 1 ? `共 ${issues.length} 项需要重选。` : ''}原来的选择仍保留，重新选择后${purpose === 'PROOF' ? '再核对费用' : '继续报价'}。`}
    action={<Button type="button" variant="outline" className="min-h-11" onClick={onReselect}>重新选择</Button>}
  />;
}

function SampleDraftLossNotice({ loss }: { loss: SampleDraftLoss | null }) {
  if (!loss) return null;
  return loss === 'item'
    ? <ActionNotice className="my-4" tone="warning" title="上次选择的打样款式无法恢复" description="收件信息已保留，请重新选择款式，再核对费用。" />
    : <ActionNotice className="my-4" tone="warning" title="上次没填完的样品内容无法恢复" description="请重新选择工单类型并填写。" />;
}

type WorkbenchCalculatorProps = {
  createEntry?: {
    purposeStorageKey?: string;
    editorSnapshot?: SampleOrderEditorSnapshot;
    onEditorSnapshot?: (snapshot: SampleOrderEditorSnapshot) => void;
    lifecycle?: OrderCreationLifecycle;
    canEditFees?: boolean;
    purpose: 'SAMPLE_SHIPMENT' | 'PROOF';
    form: SampleOrderFormState;
    context: SampleOrderContext;
    item: import('@/lib/auth/schemas').CreateOrderInput['items'][number];
    onStandard: (route: import('@/generated/prisma/enums').OrderItemPricingRoute, form: SampleOrderFormState) => void;
    onPurposeChange: (purpose: 'SAMPLE_SHIPMENT' | 'PROOF') => void;
    onComplete: () => void;
    onExternalSalesChange?: (externalSalesUserId: string | null) => void;
  };
  /** 管理员可代建的外部销售；外部销售本人使用时不传。 */
  externalSalesAccounts?: readonly ExternalSalesAccountOption[];
  options: ExternalCreateOrderOptions;
  crafts?: readonly PricingCraftIdentity[];
  draftScope?: string;
};

export function WorkbenchCalculator(props: WorkbenchCalculatorProps) {
  return <OrderCreationLeaveBoundary><WorkbenchCalculatorEditor {...props} /></OrderCreationLeaveBoundary>;
}

function WorkbenchCalculatorEditor({
  options,
  crafts = [],
  draftScope = '',
  createEntry,
  externalSalesAccounts,
}: WorkbenchCalculatorProps) {
  const uid = useId().replaceAll(':', '');
  const router = useRouter();
  const [item, setItem] = useState(() =>
    createEntry?.editorSnapshot?.item ?? createEntry?.item ?? createExternalOrderItem(
      crafts,
      options.products,
      options.papers,
      options.foilColors[0]?.name,
    ),
  );
  const { purpose, setPurpose, specialLocked, sampleFormProps, draftLoss } = useSampleWorkbenchDraft(item, setItem, draftScope, createEntry);
  const selectedPurpose = purpose === 'STANDARD' ? item.pricingRoute : purpose;
  const [markup, setMarkup] = useState('35');
  const [transferError, setTransferError] = useState<string | null>(null);
  const resultHeading = useRef<HTMLHeadingElement>(null);
  const itemFields = useRef<HTMLFieldSetElement>(null);
  const fields = orderItemFieldOptions(item, options.products, options);
  const parsed = workbenchItemQuoteSchema.safeParse({ item });
  const dimensionIssue = parsed.error?.issues.find((issue) => issue.path[1] === 'actualWidthMm' || issue.path[1] === 'actualHeightMm')?.message;
  // 已保存为工单的打样不能在这里改款式，由提交时核对。
  const unavailable = specialLocked ? [] : unavailableOrderItemSelections(
    item, options.products, options.papers, options.foilColors.map((foil) => foil.name));
  const itemErrors = { ...unavailableItemErrors(unavailable), dimensions: dimensionIssue };
  const inputIssue = unavailable[0]?.message ?? dimensionIssue ?? workbenchInputIssue(item, parsed.success);
  const { result, pending, invalidate, calculate } = useWorkbenchAutoQuote(
    purpose === 'STANDARD' && parsed.success && !inputIssue ? parsed.data : null,
    resultHeading,
    inputIssue,
  );
  function update(next: typeof item) {
    invalidate();
    setTransferError(null);
    setItem(next);
  }
  function select(change: OrderItemSelectionChange) {
    const next = selectOrderItem(item, change, { crafts, products: options.products, options }, { generateName: true });
    if (next) update(next);
  }
  function focusUnavailable() {
    const target = itemFields.current?.querySelector<HTMLElement>(
      `fieldset[id$="-${unavailable[0]?.field}"] button:not(:disabled)`);
    target?.focus({ preventScroll: true });
    target?.scrollIntoView({ block: 'center' });
  }
  const quote = result?.status === 'success' ? result.quote : null;
  const markupValid =
    markup.trim() !== '' &&
    Number.isInteger(Number(markup)) &&
    Number(markup) >= 0 &&
    Number(markup) <= 100;
  const suggested = suggestWorkbenchAmount(
    quote?.baseAmount ?? null,
    markupValid ? Number(markup) : 0,
  );
  function feeLabel(amount: string | null) {
    if (!quote) return '—';
    return amount === null ? '待核价' : formatMoney(amount);
  }
  function createOrder() {
    if (!parsed.success || inputIssue) return;
    try {
      const id = saveWorkbenchTransfer(
        window.sessionStorage,
        draftScope,
        parsed.data,
      );
      router.push(`/orders/new?fromWorkbench=${encodeURIComponent(id)}`);
    } catch {
      setTransferError('报价条件暂时无法带入，请检查浏览器存储权限后重试');
    }
  }
  return (
    <div className="@container min-w-0">
      <div className={purpose === 'SAMPLE_SHIPMENT' ? 'grid min-w-0 gap-4' : 'grid min-w-0 gap-4 @min-[881px]:grid-cols-[minmax(0,1fr)_19rem]'}>
        <Card className="min-w-0 p-4 sm:p-6">
          <h2 className="mb-4 text-lg font-semibold">{purpose === 'SAMPLE_SHIPMENT' ? '工单条件' : '款式条件'}</h2>
          <OrderPurposePicker value={selectedPurpose} disabled={specialLocked}
            onChange={(value) => {
              if (value === selectedPurpose) return;
              invalidate();
              if (value === 'SAMPLE_SHIPMENT' || value === 'PROOF') { setPurpose(value); createEntry?.onPurposeChange(value); }
              else if (value === 'STOCK_BLANK' || value === 'CUSTOM_SINGLE_FLAT_FOIL' || value === 'COLOR_PRINT') { if (createEntry) createEntry.onStandard(value, sampleFormProps.value); else { setPurpose('STANDARD'); select({ type: 'route', value }); } }
            }} />
          <SampleDraftLossNotice loss={draftLoss} />
          {purpose === 'SAMPLE_SHIPMENT' ? <div className="mt-4"><SampleOrderForm lifecycle={createEntry?.lifecycle} canEditFees={createEntry?.canEditFees} externalSalesAccounts={externalSalesAccounts} purpose="SAMPLE_SHIPMENT" {...sampleFormProps} onComplete={() => { sampleFormProps.onComplete(); createEntry?.onComplete(); }} /></div> : !options.products.length ? <EmptyState title="暂无可报价产品" description="请联系管理员配置产品后重试" /> : <fieldset ref={itemFields} disabled={specialLocked} className="min-w-0">
          <UnavailableSelectionNotice issues={unavailable} purpose={purpose} onReselect={focusUnavailable} />
          <OrderItemCraftFields
            hideRoute={purpose === 'STANDARD'}
            uid={uid}
            item={item}
            itemErrors={itemErrors}
            first
            paperKey={fields.activeExternalPaper?.key ?? null}
            paperOptions={fields.externalPaperOptions}
            foilOptions={fields.externalFoilOptions}
            onRouteChange={(value) => select({ type: 'route', value })}
            onLaminationChange={(value) =>
              update(
                normalizeExternalOrderItem({
                  item: { ...item, lamination: value },
                  crafts,
                  products: options.products,
                  paperMaterials: options.papers,
                  preserveCustomSize: true,
                  keepUnavailable: true,
                }),
              )
            }
            onPrintFoilModeChange={(value) =>
              select({ type: 'printFoil', value })
            }
            onFoilSidesChange={(front, back) =>
              select({ type: 'foil', front, back })
            }
            onBackFoilToggle={(enabled) =>
              select({
                type: 'foil',
                front: item.frontFoilColors,
                back: enabled ? [...item.frontFoilColors] : [],
              })
            }
            onFoilTechniqueChange={(value) =>
              select({ type: 'technique', value })
            }
          />
          <OrderItemMaterialFields
            uid={uid}
            item={item}
            itemErrors={itemErrors}
            paperKey={fields.activeExternalPaper?.key ?? null}
            paperOptions={fields.externalPaperOptions}
            weightOptions={fields.externalWeightOptions}
            specificationOptions={fields.externalSpecificationOptions}
            allowCustomSize
            onPaperChange={(value) => select({ type: 'paper', value })}
            onWeightChange={(value) => select({ type: 'weight', value })}
            onSpecificationChange={(value) =>
              select({ type: 'specification', value })
            }
            onCustomSizeChange={(value) =>
              select({ type: 'customSize', value })
            }
            onDimensionChange={(field, value) => select({ type: 'dimension', field, value })}
          />
          <OrderItemProductField
            value={item.productId}
            products={externalOrderCatalogCandidates(
              options.products,
              item.pricingRoute,
              item.paperType ?? '',
              item.specification ?? '',
            )}
            onChange={(productId) => update({ ...item, productId })}
          />
          <div className="mt-4 border-t pt-4">
            <OrderItemQuantityField
              uid={uid}
              item={item}
              onQuantityChange={(quantity) => update({ ...item, quantity })}
            />
          </div>
          </fieldset>}
        </Card>
        {purpose !== 'SAMPLE_SHIPMENT' && options.products.length > 0 ? <aside className="min-w-0 @min-[881px]:sticky @min-[881px]:top-20 @min-[881px]:self-start">
          {purpose === 'PROOF' ? <SampleOrderForm lifecycle={createEntry?.lifecycle} canEditFees={createEntry?.canEditFees} externalSalesAccounts={externalSalesAccounts} purpose="PROOF" item={withGeneratedStyleName(item, crafts, options.products, options.papers)} onReselectItem={unavailable.length ? focusUnavailable : undefined} {...sampleFormProps} onComplete={() => { sampleFormProps.onComplete(); createEntry?.onComplete(); }} /> : <Card className="min-w-0 gap-4 p-4 sm:p-5">
            <h2
              ref={resultHeading}
              tabIndex={-1}
              className="text-lg font-semibold focus-visible:ring-2 focus-visible:ring-ring"
            >
              加工费参考报价
            </h2>
            <div
              role="status"
              aria-live="polite"
              aria-atomic="true"
              aria-describedby={quote?.needsPricing ? `${uid}-pricing-reasons` : undefined}
              className="flex min-h-16 flex-col justify-center"
            >
              {pending ? (
                <p className="text-sm text-muted-foreground">正在计算…</p>
              ) : result?.status === 'error' ? (
                <ActionNotice tone="error" title={result.message} className="p-2 text-sm" />
              ) : quote ? (
                <p className="text-3xl font-semibold tabular-nums">
                  {feeLabel(quote.needsPricing || !markupValid ? null : suggested.suggestedAmount)}
                </p>
              ) : (
                <p className="text-sm text-muted-foreground">
                  {inputIssue ?? '正在准备报价'}
                </p>
              )}
            </div>
            <div className="space-y-2">
              <Label htmlFor={`${uid}-markup`}>加工费加价比例（%）</Label>
              <Input
                id={`${uid}-markup`}
                className="min-h-11"
                type="number"
                min={0}
                max={100}
                step={1}
                value={markup}
                aria-invalid={!markupValid}
                aria-describedby={
                  !markupValid ? `${uid}-markup-error` : undefined
                }
                onChange={(event) => setMarkup(event.target.value)}
              />
              {!markupValid ? (
                <p
                  id={`${uid}-markup-error`}
                  role="alert"
                  className="text-sm text-destructive"
                >
                  请输入 0–100 的整数
                </p>
              ) : null}
            </div>
            <dl className="space-y-2 text-sm tabular-nums">
              <div className="flex justify-between gap-2">
                <dt>基础加工费</dt>
                <dd>{feeLabel(quote?.baseAmount ?? null)}</dd>
              </div>
              <div className="flex justify-between gap-2">
                <dt>加价金额</dt>
                <dd>{feeLabel(markupValid ? suggested.markupAmount : null)}</dd>
              </div>
            </dl>
            <p className="text-xs text-muted-foreground">
              {quote?.plateFeePending ? '制版费待定；' : ''}包装、运费另计
            </p>
            <Button
              className="min-h-11"
              type="button"
              variant="outline"
              disabled={pending || !!inputIssue}
              onClick={() => void calculate(true)}
            >
              {pending
                ? '正在计算…'
                : result?.status === 'error'
                  ? '重试报价'
                  : '刷新报价'}
            </Button>
            <Button
              className="min-h-11"
              type="button"
              disabled={!!inputIssue || pending}
              onClick={createOrder}
            >
              按此款式新建工单
            </Button>
            {transferError ? (
              <ActionNotice tone="error" title={transferError} />
            ) : null}
            {/* 核价说明和展开的费用明细在操作区下方自然换行，重新报价时按钮保持原位。 */}
            <div className="border-t pt-3">
              {quote?.needsPricing ? (
                <p id={`${uid}-pricing-reasons`} className="text-sm text-warning-foreground">
                  {quote.pricingReasons?.join('；') || '部分费用待核价'}
                </p>
              ) : null}
              {quote ? (
                <Disclosure>
                  <DisclosureSummary>
                    <span>费用明细（第 {quote.processingVersion} 版）</span>
                    <DisclosureIndicator />
                  </DisclosureSummary>
                  <dl className="space-y-2 text-sm">
                    {quote.lines.map((line, index) => (
                      <div key={index} className="flex justify-between gap-3">
                        <dt>{line.name}</dt>
                        <dd className="shrink-0 tabular-nums">
                          {formatMoney(line.amount)}
                        </dd>
                      </div>
                    ))}
                  </dl>
                </Disclosure>
              ) : (
                <div aria-hidden="true" className="flex min-h-11 items-center">
                  {!inputIssue && result?.status !== 'error' ? <Skeleton className="h-4 w-32" /> : null}
                </div>
              )}
            </div>
          </Card>}
        </aside> : null}
      </div>
    </div>
  );
}

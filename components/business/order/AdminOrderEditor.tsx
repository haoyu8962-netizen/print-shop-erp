'use client';

import type * as React from 'react';

import { Disclosure, DisclosureSummary } from '@/components/ui/disclosure';
import { formatMoney } from '@/lib/dashboard/format';
import { formatYmd } from '@/lib/format/dates';

import {
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  useTransition,
  type ComponentProps,
  type ReactNode,
} from 'react';
import { useRouter } from 'next/navigation';
import Link from 'next/link';
import {
  ChevronLeft,
  FileImage,
  FileType,
  RotateCcw,
  Save,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { NativeSelect } from '@/components/ui/native-select';
import styles from './AdminOrderEditor.module.css';
import { useAdminOrderLeaveGuard } from './use-admin-order-leave-guard';
import {
  OrderEditorAuxiliaryContext,
  useOrderEditorAuxiliaryController,
} from './use-order-editor-auxiliary';
import { isPlainColorPrint, OrderItemFoilSidePicker } from './OrderFoilColorPicker';
import { formatFoilColors, hasSameFoilColors } from '@/lib/order/foil-colors';
import { orderItemFigure, orderItemFigureLabels } from '@/lib/order/item-figure';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Card, CardContent, CardHeader } from '@/components/ui/card';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import {
  ActionNotice,
  ConfirmActionController,
  ConfirmActionDialog,
  MetaList,
  PageHeader,
  callFailureMessage,
  reloginLink,
} from '@/components/ui-business';
import { OrderStatusBadge } from './OrderStatusBadge';
import { EditOrderForm } from './EditOrderForm';
import {
  OrderChangePendingChargeEditor,
  buildOrderChangePendingChargeResolutions,
  type OrderChangePendingChargeDrafts,
} from './OrderChangeReviewForm';
import {
  buildItemPriceResolutions, changeItemPriceDraft, mergeItemPriceDrafts, OrderChangeItemPriceEditor, type OrderChangeItemPriceDrafts,
} from './OrderChangeItemPriceEditor';
import { DesignUploadPanel } from './DesignUploadPanel';
import { appendReceipt } from '@/lib/admin/receipt';
import { ORDER_PRICING_ROUTE_LABELS } from '@/lib/order/pricing-route';
import {
  listOrderChangeSpecificationOptions,
  type OrderChangeSpecificationOption,
  type OrderChangeCatalogProduct,
} from '@/lib/order/change-request-catalog-identity';
import { amountChangeValues, clearedWeightText, pendingPriceNoun, replacedConfirmedAmountTexts } from '@/lib/order/change-request-display';
import { externalPriceBusinessText } from '@/lib/price/external-price-display';
import { paperDisplayLabel, paperNameIncludesWeight } from '@/lib/rules/paper-label';
import {
  previewAdminOrderEditAction,
  saveAdminOrderEditAction,
} from '@/actions/admin-order-edit';
import type {
  AdminOrderEditInput,
  AdminOrderEditPreview,
} from '@/lib/order/admin-edit-schema';
import type {
  OrderItemPricingRoute,
  OrderStatus,
} from '@/generated/prisma/enums';

type EditFormProps = ComponentProps<typeof EditOrderForm>;
function reviewedEditCommand(payload: AdminOrderEditInput, review: AdminOrderEditPreview): AdminOrderEditInput {
  return { ...payload, expectedQuoteToken: review.quoteToken,
    expectedProductionFactsToken: review.productionFactsToken, expectedPriceRevision: review.priceRevision };
}
export type AdminEditorItem = {
  id: string;
  sequence: number;
  fig: number | null;
  name: string;
  quantity: number;
  pack: number | null;
  productId: string | null;
  pricingRoute: OrderItemPricingRoute;
  specification: string | null;
  paperType: string | null;
  paperWeightGsm: number | null;
  frontFoilColors: string[];
  backFoilColors: string[];
  subtotal: string | null;
  details?: ReactNode;
  packagingEditable: boolean;
  designs: ComponentProps<typeof DesignUploadPanel>['designs'];
};
type DraftItem = {
  id: string;
  name: string;
  quantity: string;
  pack: string;
  productId: string | null;
  specification: string;
  front: string[];
  back: string[];
};
type Difference = { field?: string; label: string; before: string; after: string };
type Props = {
  orderId: string;
  orderNo: string;
  status: OrderStatus;
  revision: number;
  workOrderVersion: number;
  items: AdminEditorItem[];
  products: OrderChangeCatalogProduct[];
  foilColors?: string[];
  form: Omit<
    EditFormProps,
    'onReview' | 'onFormChange' | 'formId' | 'designLayout'
  >;
  canModify: boolean;
  canEditDesigns: boolean;
  productionLocked: boolean;
  /** 寄样品或打样：款式只能查看，改款须新建工单（服务端同样拒绝）。 */
  sampleOrder?: boolean;
  fees: ReactNode;
  deliveries?: ReactNode;
  itemRemarks?: ReactNode;
  pendingNotice?: ReactNode;
};
const foilSidesText = (item: Pick<DraftItem, 'front' | 'back'>) =>
  `正面 ${formatFoilColors(item.front, '无')} / 反面 ${formatFoilColors(item.back, '无')}`;
const subscribeToHydration = () => () => {};
const clientReady = () => true;
const serverReady = () => false;
const initialDraft = (item: AdminEditorItem): DraftItem => ({
  id: item.id,
  name: item.name,
  quantity: String(item.quantity),
  pack: item.pack === null ? '' : String(item.pack),
  productId: item.productId,
  specification: item.specification ?? '',
  front: [...new Set(item.frontFoilColors)],
  back: [...new Set(item.backFoilColors)],
});
function formValues(data: FormData): Record<string, string> {
  // The checkbox's successful control precedes its hidden false fallback.
  return Object.fromEntries(
    [...new Set(data.keys())].map((key) => [key, String(data.get(key))]),
  );
}
const fieldNames: Record<string, string> = {
  customName: '工单名称',
  externalSalesUserId: '关联外部销售',
  remark: '工单备注',
  packageRequirement: '包装补充说明',
  isUrgent: '急单',
  shipments: '收货信息',
};

/** Only collect changed form fields; inactive historical accounts must round-trip without reassignment. */
export function changedAdminOrderFields(
  before: Record<string, string>,
  after: Record<string, string>,
) {
  return Object.fromEntries(
    Object.entries(after).filter(
      ([key, value]) => key !== 'expectedEditVersion' && before[key] !== value,
    ),
  );
}

export function AdminOrderEditor(props: Props) {
  const router = useRouter();
  const saveButtonRef = useRef<HTMLButtonElement>(null);
  const fileButtonRef = useRef<HTMLButtonElement | null>(null);
  const detailsButtonRef = useRef<HTMLButtonElement | null>(null);
  const [filesFor, setFilesFor] = useState<string | null>(null);
  const [fileBusy, setFileBusy] = useState(false);
  const [detailsFor, setDetailsFor] = useState<string | null>(null);
  const fileItem = props.items.find((item) => item.id === filesFor);
  const detailItem = props.items.find((item) => item.id === detailsFor);
  const formId = 'admin-order-edit-form';
  const [drafts, setDrafts] = useState(() => props.items.map(initialDraft));
  const [date, setDate] = useState(props.form.initial.promisedDate ?? '');
  const baseline = useRef<Record<string, string> | null>(null);
  const [metadataChanges, setMetadataChanges] = useState<Difference[]>([]);
  const ready = useSyncExternalStore(
    subscribeToHydration,
    clientReady,
    serverReady,
  );
  const [pending, startTransition] = useTransition();
  const saveInFlightRef = useRef(false);
  const submittedRef = useRef<AdminOrderEditInput | null>(null);
  const [review, setReview] = useState<AdminOrderEditPreview | null>(null);
  const [payload, setPayload] = useState<AdminOrderEditInput | null>(null);
  const [error, setError] = useState('');
  const [chargeDrafts, setChargeDrafts] =
    useState<OrderChangePendingChargeDrafts>({});
  const [itemPriceDrafts, setItemPriceDrafts] = useState<OrderChangeItemPriceDrafts>({});
  const [leaving, setLeaving] = useState(false);
  const pendingNavigationRef = useRef<(() => void) | null>(null);
  const destinationRef = useRef(`/orders/${props.orderId}`);
  const leaveSourceRef = useRef<HTMLElement | null>(null);
  const readForm = () => {
    const element = document.getElementById(formId) as HTMLFormElement | null;
    return element ? formValues(new FormData(element)) : {};
  };
  const { differences, itemChanges } = buildEditorChanges(
    metadataChanges, drafts, props, date,
  );
  const dirty = differences.length > 0;
  const auxiliary = useOrderEditorAuxiliaryController(
    !ready || dirty || pending || fileBusy || Boolean(props.form.blocked),
  );
  const { allowNavigation } = useAdminOrderLeaveGuard({
    protectedLeave: dirty || fileBusy || auxiliary.dirty || auxiliary.pending,
    onBlocked: (navigation) => {
      if (pending || fileBusy || auxiliary.pending) return;
      pendingNavigationRef.current = navigation.resume;
      setLeaving(true);
    },
  });
  // 内容变化后须重新核对；payload 和补填的运费留到下次核对时，按实际提交的内容决定是否沿用。
  function hideReview() {
    setReview(null);
    setError('');
  }
  function updateDraft(id: string, changes: Partial<DraftItem>) {
    setDrafts((items) =>
      items.map((item) => (item.id === id ? { ...item, ...changes } : item)),
    );
    hideReview();
  }
  function metadataChanged() {
    // Controlled fields (including the serialized shipment array) render before we read the form.
    updateEditorMetadata({ readForm, baseline, formId, setMetadataChanges, hideReview });
  }
  const editContent = (values: Record<string, string>) =>
    buildEditContent({ baseline: baseline.current, values, props, itemChanges, date });
  function preview(data: FormData) {
    const content = editContent(formValues(data));
    const isUnchanged = payload !== null && isSameEdit(payload, content);
    if (!isUnchanged) {
      setPayload(null);
      setChargeDrafts({});
      setItemPriceDrafts({});
    }
    previewEditorChanges({
      content, requestId: isUnchanged ? payload.requestId : crypto.randomUUID(),
      setError, startTransition, setPayload, setReview, setChargeDrafts, setItemPriceDrafts,
    });
  }
  /** 重新核价和保存都只提交核对过的内容；与当前输入不同时要求重新核对。 */
  function matchesCurrentInput(reviewed: AdminOrderEditInput) {
    if (isSameEdit(reviewed, editContent(readForm()))) return true;
    hideReview();
    setError('工单内容已变化，请点击「保存修改…」重新核对。');
    return false;
  }
  const chargeBuild = buildOrderChangePendingChargeResolutions(
    review?.pendingCharges ?? [],
    chargeDrafts,
  );
  const itemPriceBuild = buildItemPriceResolutions(review?.pendingItemPrices ?? [], itemPriceDrafts);
  const pricesIncomplete = chargeBuild.missing.length + itemPriceBuild.missing.length > 0;
  const pricesMatchPreview =
    !pricesIncomplete &&
    JSON.stringify([chargeBuild.resolutions, itemPriceBuild.resolutions]) ===
      JSON.stringify([payload?.pendingChargeResolutions ?? [], payload?.itemPriceResolutions ?? []]);
  const confirmOpen =
    review !== null && review.complete && pricesMatchPreview;
  /** 曾经提交保存的编号只用于同样的补填内容；改了金额或依据就换新编号。 */
  function requestIdFor(entered: Pick<AdminOrderEditInput, 'pendingChargeResolutions' | 'itemPriceResolutions'>, requestId: string) {
    const submitted = submittedRef.current;
    const text = (input: typeof entered) => JSON.stringify([input.pendingChargeResolutions ?? [], input.itemPriceResolutions ?? []]);
    return submitted?.requestId === requestId && text(submitted) !== text(entered) ? crypto.randomUUID() : requestId;
  }
  function repriceWithEntries() {
    if (!payload || pricesIncomplete || !matchesCurrentInput(payload)) return;
    const next = {
      ...payload,
      requestId: requestIdFor({ pendingChargeResolutions: chargeBuild.resolutions, itemPriceResolutions: itemPriceBuild.resolutions }, payload.requestId),
      pendingChargeResolutions: chargeBuild.resolutions,
      ...(itemPriceBuild.resolutions.length > 0 ? { itemPriceResolutions: itemPriceBuild.resolutions } : {}),
    };
    setError('');
    startTransition(async () => {
      try {
        const result = await previewAdminOrderEditAction(next);
        if (result.status === 'error') {
          setError(result.message);
          return;
        }
        if (result.status === 'preview') {
          setPayload(next);
          setReview(result.preview);
        }
      } catch {
        setError(await callFailureMessage('重新核价未完成，请稍后重试。'));
      }
    });
  }
  function save() {
    if (saveInFlightRef.current || !payload || !review || !pricesMatchPreview || !matchesCurrentInput(payload)) return;
    // The confirmation's close event can run before pending has rendered.
    saveInFlightRef.current = true;
    submittedRef.current = payload;
    startTransition(async () => {
      try {
        const result = await saveAdminOrderEditAction(reviewedEditCommand(payload, review));
        if (result.status === 'error') {
          setError(result.message);
          setReview(null);
          return;
        }
        if (result.status === 'saved') {
          allowNavigation();
          // The save action revalidated /orders/[id]; push alone renders it fresh.
          router.push(appendReceipt(`/orders/${props.orderId}`, { updated: '1' }));
        }
      } catch {
        setError(await callFailureMessage('保存结果未确认，请刷新核对工单后再操作。'));
        setReview(null);
      } finally {
        saveInFlightRef.current = false;
      }
    });
  }
  const locked =
    !ready ||
    pending ||
    fileBusy ||
    auxiliary.dirty ||
    auxiliary.pending ||
    Boolean(props.form.blocked);
  useEffect(() => {
    if (!locked && baseline.current === null) baseline.current = readForm();
  }, [locked]);
  return (
    <div
      className={`admin-wrap-anywhere mx-auto min-w-0 max-w-[880px] space-y-3 pb-8 [&_[data-slot=card]]:gap-3 [&_[data-slot=card]]:shadow-none [&_button]:min-h-11 [&_input:not([type=hidden])]:min-h-11 [&_select]:min-h-11`}
    >
      <EditorActionsSection {...{
        pending, fileBusy, auxiliary, destinationRef,
        props, pendingNavigationRef, router, dirty,
        leaveSourceRef, setLeaving, differences, locked,
        saveButtonRef, formId,
      }} />
      {props.pendingNotice}
      {review && !confirmOpen ? (
        <EditorPricingSection {...{
          review, chargeDrafts, setChargeDrafts, itemPriceDrafts, setItemPriceDrafts, pending, repriceWithEntries,
          incomplete: pricesIncomplete,
        }} />
      ) : null}
      {auxiliary.dirty ? (
        <p role="status" className="text-sm text-muted-foreground">
          请先保存或还原下方费用输入，再修改工单资料与款式。
        </p>
      ) : null}
      {error ? (
        <ActionNotice tone="error" title="未完成保存" description={error} action={reloginLink(error)} />
      ) : null}
      <DraftItemsSection {...{
        drafts, props, locked, updateDraft,
        fileButtonRef, setFilesFor, detailsButtonRef,
        setDetailsFor,
      }} />
      <EditOrderForm
        {...props.form}
        designLayout
        designFields={
          <EditorField label="承诺交期" htmlFor="admin-promised-date">
            <Input
              id="admin-promised-date"
              type="date"
              value={date}
              disabled={locked || !props.canModify}
              onChange={(event) => {
                setDate(event.target.value);
                hideReview();
              }}
            />
          </EditorField>
        }
        formId={formId}
        onFormChange={metadataChanged}
        onReview={preview}
        blocked={props.form.blocked}
        busy={
          !ready || pending || fileBusy || auxiliary.dirty || auxiliary.pending
        }
      />
      <OrderEditorAuxiliaryContext.Provider value={auxiliary.context}>
        {props.deliveries}
        {props.itemRemarks}
        <section aria-label="费用核对" className="space-y-3">
          {dirty ? (
            <p className="text-xs text-muted-foreground">
              请先保存当前修改，再核定人工费用或维护制版明细。
            </p>
          ) : null}
          <fieldset
            disabled={
              dirty || pending || fileBusy || Boolean(props.form.blocked)
            }
            className="min-w-0 space-y-3"
          >
            {props.fees}
          </fieldset>
        </section>
      </OrderEditorAuxiliaryContext.Provider>
      <EditorConfirmationSection {...{
        confirmOpen, pending, saveInFlightRef, setReview, saveButtonRef,
        save, differences, review, props,
      }} />
      <EditorFilesSection {...{
        fileItem, figureLabel: fileItem && orderItemFigureLabels(props.items).get(fileItem.id), fileBusy, setFilesFor, fileButtonRef,
        dirty, auxiliary, props, pending,
        setFileBusy,
      }} />
      <Dialog
        open={Boolean(detailItem)}
        onOpenChange={(open) => {
          if (!open) setDetailsFor(null);
        }}
      >
        <DialogContent finalFocus={detailsButtonRef}>
          <DialogHeader>
            <DialogTitle>第 {detailItem && orderItemFigureLabels(props.items).get(detailItem.id)} 款生产信息</DialogTitle>
            <DialogDescription>工艺与生产资料</DialogDescription>
          </DialogHeader>
          {detailItem?.details}
        </DialogContent>
      </Dialog>
      <ConfirmActionController
        level="L2"
        open={leaving}
        onOpenChange={setLeaving}
        focusReturnRef={leaveSourceRef}
        cancelLabel="继续编辑"
        onConfirm={() => {
          allowNavigation();
          pendingNavigationRef.current?.();
        }}
      >
        <ConfirmActionDialog
          action="放弃未保存修改并离开"
          changes={[]}
          consequences={[
            ...(differences.length
              ? [`${differences.length} 处未保存修改将丢失。`]
              : []),
            ...(auxiliary.dirty ? ['未保存的费用输入将丢失。'] : []),
            '已保存的工单资料保持不变。',
          ]}
          confirmText="放弃修改并离开"
          danger
        />
      </ConfirmActionController>
    </div>
  );
}

function EditorPricingSection({
  review,
  chargeDrafts,
  setChargeDrafts,
  itemPriceDrafts,
  setItemPriceDrafts,
  pending,
  incomplete,
  repriceWithEntries,
}: {
  review: AdminOrderEditPreview;
  chargeDrafts: OrderChangePendingChargeDrafts;
  setChargeDrafts: React.Dispatch<React.SetStateAction<OrderChangePendingChargeDrafts>>;
  itemPriceDrafts: OrderChangeItemPriceDrafts;
  setItemPriceDrafts: React.Dispatch<React.SetStateAction<OrderChangeItemPriceDrafts>>;
  pending: boolean;
  incomplete: boolean;
  repriceWithEntries: () => void;
}) {
  const pendingCharges = review.pendingCharges ?? [];
  const pendingItemPrices = review.pendingItemPrices ?? [];
  const noun = pendingPriceNoun({ pendingCharges, pendingItemPrices });
  return (
    <section
      aria-label="核价结果"
      className="space-y-3 rounded-xl border bg-card p-4"
    >
      {review.blockers.length ? (
        <ActionNotice
          tone="error"
          title="本次修改暂不能保存"
          description={review.blockers.join('；')}
        />
      ) : null}
      {pendingCharges.length + pendingItemPrices.length > 0 ? (
        <>
          <p className="text-sm text-muted-foreground" role="status">
            补齐以下{noun}并重新核价后才能保存。
          </p>
          <OrderChangeItemPriceEditor
            items={pendingItemPrices}
            drafts={itemPriceDrafts}
            disabled={pending}
            onChange={(...change) => setItemPriceDrafts((drafts) => changeItemPriceDraft(drafts, ...change))}
          />
          <OrderChangePendingChargeEditor
            charges={pendingCharges}
            drafts={chargeDrafts}
            disabled={pending}
            onChange={(key, field, value) =>
              setChargeDrafts((drafts) => ({
                ...drafts,
                [key]: {
                  ...(drafts[key] ?? { amount: '', reason: '' }),
                  [field]: value,
                },
              }))
            }
          />
          <Button
            variant="outline"
            disabled={pending || incomplete}
            onClick={repriceWithEntries}
          >
            补齐{noun}并重新核价
          </Button>
        </>
      ) : null}
    </section>
  );
}

type RenderEditorConfirmationOptions = {
  confirmOpen: boolean;
  pending: boolean;
  saveInFlightRef: React.RefObject<boolean>;
  setReview: React.Dispatch<React.SetStateAction<AdminOrderEditPreview | null>>;
  saveButtonRef: React.RefObject<HTMLButtonElement | null>;
  save: () => void;
  differences: Difference[];
  review: AdminOrderEditPreview | null;
  props: Props;
};

function EditorConfirmationSection({
  confirmOpen,
  pending,
  saveInFlightRef,
  setReview,
  saveButtonRef,
  save,
  differences,
  review,
  props,
}: RenderEditorConfirmationOptions) {
  return (
    <ConfirmActionController
      level="L2"
      open={confirmOpen}
      onOpenChange={(open) => {
        if (!open && !pending && !saveInFlightRef.current) setReview(null);
      }}
      focusReturnRef={saveButtonRef}
      cancelLabel="再改改"
      disabled={pending}
      onConfirm={save}
    >
      <ConfirmActionDialog
        action="保存工单修改"
        changes={[
          ...differences.map((diff) => ({
            label: diff.label,
            old: diff.before || '未填写',
            new: diff.after || '未填写',
          })),
          ...(review?.amountChanges ?? []).map(amountChangeValues),
          ...(review
            ? [
                {
                  label: '金额',
                  old: review.oldTotal === null ? '待核定' : formatMoney(review.oldTotal),
                  new: review.newTotal === null ? '待核定' : formatMoney(review.newTotal),
                },
              ]
            : []),
        ]}
        consequences={[
          ...(differences.some((diff) => diff.field === 'externalSalesUserId')
            ? ['工单及后续对账归属新账号，原账号将无法查看此工单。']
            : []),
          // 版本与重印以预览结果为准：暂停单按暂停前的阶段处理。
          ...(review?.changesRevision
            ? review.workOrderVersionAfter > props.workOrderVersion
              ? [
                  `工单版本 v${props.workOrderVersion} → v${review.workOrderVersionAfter}。`,
                  ...(review.reprintsPaper ? ['原纸质工单作废，保存后需打印新版工单。'] : []),
                  ...(props.status === 'ON_HOLD' ? ['工单仍保持暂停，恢复生产后按新版执行。'] : []),
                ]
              : ['保留当前纸质工单版本。']
            : ['仅修改资料，保留当前工单版本与费用。']),
          ...replacedConfirmedAmountTexts(review?.amountChanges ?? [], '保存'),
          ...(review?.clearedWeights ?? []).map(clearedWeightText),
        ]}
        confirmText="保存修改"
      />
    </ConfirmActionController>
  );
}

type EditContent = Omit<
  AdminOrderEditInput,
  'requestId' | 'pendingChargeResolutions' | 'itemPriceResolutions' | 'expectedQuoteToken' | 'expectedPriceRevision' | 'expectedProductionFactsToken'
>;

function buildEditContent({ baseline, values, props, itemChanges, date }: {
  baseline: Record<string, string> | null;
  values: Record<string, string>;
  props: Props;
  itemChanges: AdminOrderEditInput['items'];
  date: string;
}): EditContent {
  const fields: AdminOrderEditInput['fields'] = {
    ...changedAdminOrderFields(baseline ?? {}, values),
    expectedEditVersion: String(props.form.expectedEditVersion),
  };
  if (typeof fields.shipments === 'string') fields.shipments = JSON.parse(fields.shipments);
  return {
    orderId: props.orderId,
    expectedRevision: props.revision,
    expectedWorkOrderVersion: props.workOrderVersion,
    fields,
    items: itemChanges,
    ...(date !== (props.form.initial.promisedDate ?? '') ? { promisedDate: date || null } : {}),
  };
}

/** 数量等字段已转为提交时的数值，`02000` 与 `2000` 视为相同。 */
function isSameEdit(reviewed: AdminOrderEditInput, content: EditContent): boolean {
  const { requestId, pendingChargeResolutions, itemPriceResolutions } = reviewed;
  return JSON.stringify({ ...content, requestId, pendingChargeResolutions, itemPriceResolutions }) === JSON.stringify(reviewed);
}

type PreviewEditorChangesOptions = {
  content: EditContent;
  requestId: string;
  setError: React.Dispatch<React.SetStateAction<string>>;
  startTransition: React.TransitionStartFunction;
  setPayload: React.Dispatch<React.SetStateAction<AdminOrderEditInput | null>>;
  setReview: React.Dispatch<React.SetStateAction<AdminOrderEditPreview | null>>;
  setChargeDrafts: React.Dispatch<React.SetStateAction<OrderChangePendingChargeDrafts>>;
  setItemPriceDrafts: React.Dispatch<React.SetStateAction<OrderChangeItemPriceDrafts>>;
};

function previewEditorChanges({
  content,
  requestId,
  setError,
  startTransition,
  setPayload,
  setReview,
  setChargeDrafts,
  setItemPriceDrafts,
}: PreviewEditorChangesOptions) {
  const input: AdminOrderEditInput = { ...content, requestId };
  setError('');
  startTransition(async () => {
    try {
      const result = await previewAdminOrderEditAction(input);
      if (result.status === 'error') {
        setError(result.message);
        return;
      }
      if (result.status === 'preview') {
        setPayload(input);
        setReview(result.preview);
        setItemPriceDrafts((filled) => mergeItemPriceDrafts(result.preview.pendingItemPrices ?? [], filled));
        setChargeDrafts((filled) =>
          Object.fromEntries(
            (result.preview.pendingCharges ?? []).map((charge) => [
              charge.businessKey,
              filled[charge.businessKey] ?? { amount: charge.amount ?? '', reason: charge.reason ?? '' },
            ]),
          ),
        );
      }
    } catch {
      setError(await callFailureMessage('预览未完成，请检查网络后重试；尚未保存修改。'));
    }
  });
}

type UpdateEditorMetadataOptions = {
  readForm: () => Record<string, string>;
  baseline: React.RefObject<Record<string, string> | null>;
  formId: string;
  setMetadataChanges: React.Dispatch<React.SetStateAction<Difference[]>>;
  hideReview: () => void;
};

function updateEditorMetadata({
  readForm,
  baseline,
  formId,
  setMetadataChanges,
  hideReview,
}: UpdateEditorMetadataOptions) {
  window.setTimeout(() => {
    const values = readForm();
    if (Object.keys(values).length < Object.keys(baseline.current ?? {}).length) return;
    const changed = changedAdminOrderFields(baseline.current ?? values, values);
    const formElement = document.getElementById(formId) as HTMLFormElement | null;
    setMetadataChanges(
      Object.entries(changed).flatMap(([key, value]) => {
        if (key === 'shipments') {
          type ShipmentValues = {
            id: string;
            receiverName?: string;
            receiverPhone?: string;
            receiverAddress?: string;
            expressCode?: string;
          };
          const beforeRows = JSON.parse(baseline.current?.shipments ?? '[]') as ShipmentValues[];
          const afterRows = JSON.parse(value) as ShipmentValues[];
          const labels = {
            receiverName: '收件人',
            receiverPhone: '收货电话',
            receiverAddress: '收货地址',
            expressCode: '快递代码',
          };
          return afterRows.flatMap((row, index) => {
            const old = beforeRows.find((candidate) => candidate.id === row.id);
            return (Object.keys(labels) as Array<keyof typeof labels>).flatMap((field) =>
              (old?.[field] ?? '') === (row[field] ?? '')
                ? []
                : [
                    {
                      label: `第 ${index + 1} 票 · ${labels[field]}`,
                      before: old?.[field] || '未填写',
                      after: row[field] || '未填写',
                    },
                  ],
            );
          });
        }
        const before = baseline.current?.[key] ?? '';
        const display = (entry: string) =>
          key === 'isUrgent'
            ? entry === 'true' || entry === 'on'
              ? '急单'
              : '普通'
            : entry || '未填写';
        if (key === 'externalSalesUserId') {
          const select = formElement?.elements.namedItem(key) as HTMLSelectElement | null;
          const account = (id: string) =>
            [...(select?.options ?? [])].find((option) => option.value === id)?.text ?? '未关联';
          return [
            {
              field: key,
              label: fieldNames[key],
              before: account(before),
              after: account(value),
            },
          ];
        }
        return [
          {
            label: fieldNames[key] ?? key,
            before: display(before),
            after: display(value),
          },
        ];
      }),
    );
    hideReview();
  }, 0);
}

function editorCatalogChange(source: AdminEditorItem, draft: DraftItem) {
  if (draft.productId === source.productId && draft.specification === (source.specification ?? '')) return {};
  if (source.pricingRoute === 'STOCK_BLANK') {
    return { targetBlankIdentity: {
      paperType: source.paperType ?? '',
      paperWeightGsm: source.paperWeightGsm ?? 0,
      specification: draft.specification,
    } };
  }
  if (!draft.productId) return {};
  return { targetProductId: draft.productId, specification: draft.specification };
}

function buildEditorChanges(
  metadataChanges: Difference[],
  drafts: DraftItem[],
  props: Props,
  date: string,
) {
  const itemChanges: AdminOrderEditInput['items'] = [];
  const differences: Difference[] = [...metadataChanges];
  const figureLabels = orderItemFigureLabels(props.items);
  for (const draft of drafts) {
    const source = props.items.find((item) => item.id === draft.id)!;
    const original = initialDraft(source);
    const label = `第 ${figureLabels.get(source.id)} 款`;
    const change: AdminOrderEditInput['items'][number] = {
      operation: 'UPDATE',
      itemId: source.id,
    };
    if (draft.name !== original.name) {
      change.name = draft.name;
      differences.push({
        label: `${label} · 名称`,
        before: source.name,
        after: draft.name,
      });
    }
    if (Number(draft.quantity) !== source.quantity) {
      change.quantity = Number(draft.quantity);
      differences.push({
        label: `${label} · 数量`,
        before: `${source.quantity} 个`,
        after: `${draft.quantity || '0'} 个`,
      });
    }
    if (draft.pack !== original.pack) {
      change.pack = Number(draft.pack);
      differences.push({
        label: `${label} · 每包数量`,
        before: original.pack || '未记录',
        after: draft.pack || '未填写',
      });
    }
    if (draft.productId !== original.productId || draft.specification !== original.specification) {
      Object.assign(change, editorCatalogChange(source, draft));
      differences.push({
        label: `${label} · 规格`,
        before: externalPriceBusinessText(original.specification),
        after: externalPriceBusinessText(draft.specification),
      });
    }
    if (
      !hasSameFoilColors(draft.front, original.front) ||
      !hasSameFoilColors(draft.back, original.back)
    ) {
      change.frontFoilColors = draft.front;
      change.backFoilColors = draft.back;
      differences.push({
        label: `${label} · 烫金`,
        before: foilSidesText(original),
        after: foilSidesText(draft),
      });
    }
    if (Object.keys(change).length > 2) itemChanges.push(change);
  }
  if (date !== (props.form.initial.promisedDate ?? ''))
    differences.push({
      label: '承诺交期',
      before: formatYmd(props.form.initial.promisedDate, '未设置'),
      after: formatYmd(date, '未设置'),
    });
  return { differences, itemChanges };
}

type RenderEditorFilesOptions = {
  fileItem: AdminEditorItem | undefined;
  figureLabel: string | undefined;
  fileBusy: boolean;
  setFilesFor: React.Dispatch<React.SetStateAction<string | null>>;
  fileButtonRef: React.RefObject<HTMLButtonElement | null>;
  dirty: boolean;
  auxiliary: ReturnType<typeof useOrderEditorAuxiliaryController>;
  props: Props;
  pending: boolean;
  setFileBusy: React.Dispatch<React.SetStateAction<boolean>>;
};

function EditorFilesSection({
  fileItem,
  figureLabel,
  fileBusy,
  setFilesFor,
  fileButtonRef,
  dirty,
  auxiliary,
  props,
  pending,
  setFileBusy,
}: RenderEditorFilesOptions) {
  return (
    <Dialog
      open={Boolean(fileItem)}
      onOpenChange={(open) => {
        if (!open && !fileBusy) setFilesFor(null);
      }}
    >
      <DialogContent finalFocus={fileButtonRef} showCloseButton={!fileBusy}>
        <DialogHeader>
          <DialogTitle>第 {fileItem && figureLabel} 款设计文件</DialogTitle>
          <DialogDescription>
            {dirty || auxiliary.dirty
              ? '请先保存或还原当前修改，再上传或删除文件。'
              : props.canEditDesigns
                ? '上传与删除立即保存到该款式。'
                : '当前工单阶段仅可查看已有文件。'}
          </DialogDescription>
        </DialogHeader>
        {fileItem ? (
          <DesignUploadPanel
            orderId={props.orderId}
            orderItemId={fileItem.id}
            designs={fileItem.designs}
            canEdit={
              props.canEditDesigns && !dirty && !pending && !auxiliary.dirty && !auxiliary.pending
            }
            onBusyChange={setFileBusy}
          />
        ) : null}
      </DialogContent>
    </Dialog>
  );
}

type RenderEditorActionsOptions = {
  pending: boolean;
  fileBusy: boolean;
  auxiliary: ReturnType<typeof useOrderEditorAuxiliaryController>;
  destinationRef: React.RefObject<string>;
  props: Props;
  pendingNavigationRef: React.RefObject<(() => void) | null>;
  router: ReturnType<typeof useRouter>;
  dirty: boolean;
  leaveSourceRef: React.RefObject<HTMLElement | null>;
  setLeaving: React.Dispatch<React.SetStateAction<boolean>>;
  differences: Difference[];
  locked: boolean;
  saveButtonRef: React.RefObject<HTMLButtonElement | null>;
  formId: string;
};

function EditorActionsSection({
  pending,
  fileBusy,
  auxiliary,
  destinationRef,
  props,
  pendingNavigationRef,
  router,
  dirty,
  leaveSourceRef,
  setLeaving,
  differences,
  locked,
  saveButtonRef,
  formId,
}: RenderEditorActionsOptions) {
  return (
    <div
      role="group"
      aria-label="编辑工单操作"
      className="-mx-1 flex flex-col items-stretch justify-between gap-3 px-1 py-3 sm:flex-row sm:flex-wrap sm:items-center"
    >
      <PageHeader
        className="min-w-0 flex-1"
        breadcrumb={
          // 与 PageHeader 的 back 同一外观；编辑页要在保存/上传期间禁用返回并走离开确认，
          // 所以不用 back 的纯 Link，而是受控按钮。
          <Button
            variant="ghost"
            data-slot="page-header-back"
            className="-ml-1 min-h-11 gap-1 px-1 text-sm font-normal text-muted-foreground hover:bg-transparent hover:text-foreground"
            disabled={pending || fileBusy || auxiliary.pending}
            onClick={(event) => {
              destinationRef.current = `/orders/${props.orderId}`;
              pendingNavigationRef.current = () => router.push(destinationRef.current);
              if (dirty || auxiliary.dirty) {
                leaveSourceRef.current = event.currentTarget;
                setLeaving(true);
              } else router.push(destinationRef.current);
            }}
          >
            <ChevronLeft aria-hidden="true" className="size-4" />
            返回工单详情
          </Button>
        }
        title="编辑工单"
        status={<OrderStatusBadge status={props.status} />}
        subtitle={
          <>
            <p className="break-all">{props.form.initial.customName?.trim() || '未命名工单'}</p>
            <Disclosure>
              <DisclosureSummary>工单信息</DisclosureSummary>
              <p className="break-all pb-3 text-xs">
                <MetaList><span>{props.orderNo}</span><span>第 {props.workOrderVersion} 版</span></MetaList>
              </p>
            </Disclosure>
          </>
        }
      />
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-xs text-muted-foreground" aria-live="polite">
          {auxiliary.pending
            ? '正在处理费用…'
            : auxiliary.dirty
              ? '费用有未保存修改'
              : dirty
                ? `已改 ${differences.length} 处`
                : '未修改'}
        </span>
        <Button
          variant="outline"
          disabled={!dirty || locked}
          onClick={(event) => {
            destinationRef.current = `/orders/${props.orderId}`;
            pendingNavigationRef.current = () => router.push(destinationRef.current);
            leaveSourceRef.current = event.currentTarget;
            setLeaving(true);
          }}
        >
          放弃
        </Button>
        <Button ref={saveButtonRef} type="submit" form={formId} disabled={!dirty || locked}>
          <Save className="size-4" />
          {pending ? '正在处理…' : '保存修改…'}
        </Button>
      </div>
    </div>
  );
}

type RenderDraftItemsOptions = {
  drafts: DraftItem[];
  props: Props;
  locked: boolean;
  updateDraft: (id: string, changes: Partial<DraftItem>) => void;
  fileButtonRef: React.RefObject<HTMLButtonElement | null>;
  setFilesFor: React.Dispatch<React.SetStateAction<string | null>>;
  detailsButtonRef: React.RefObject<HTMLButtonElement | null>;
  setDetailsFor: React.Dispatch<React.SetStateAction<string | null>>;
};

function DraftItemsSection({
  drafts,
  props,
  locked,
  updateDraft,
  fileButtonRef,
  setFilesFor,
  detailsButtonRef,
  setDetailsFor,
}: RenderDraftItemsOptions) {
  return (
    <Card id="edit-items">
      <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2">
        <h2 className="text-base font-semibold">款式（{drafts.length} 款）</h2>
        <span className="text-xs text-muted-foreground">
          总量{' '}
          {drafts
            .reduce((sum, item) => sum + (Number(item.quantity) || 0), 0)
            .toLocaleString('zh-CN')}{' '}
          个
        </span>
      </CardHeader>
      <CardContent className="space-y-3">
        {props.sampleOrder ? (
          <p className="text-sm text-muted-foreground">
            寄样品和打样的款式不能在这里修改。需要更换名称、数量、规格或颜色时，请
            <Link href="/orders/new" className="mx-1 underline underline-offset-2">
              新建工单
            </Link>
            。
          </p>
        ) : props.productionLocked ? (
          <p className="text-sm text-muted-foreground">
            已有生产记录的款式保持锁定。生产变更请通过工单详情的修改申请处理。
          </p>
        ) : null}
        {!drafts.length ? (
          <ActionNotice
            tone="warning"
            title="未记录款式"
            description="这张历史工单缺少创建时的款式和分袋记录，无法还原生产报价。请核对原始资料后新建完整工单。"
          />
        ) : null}
        {drafts.map((draft) => {
          const source = props.items.find((item) => item.id === draft.id)!;
          const stylesLocked = locked || !props.canModify || props.productionLocked || Boolean(props.sampleOrder);
          const factsLocked = stylesLocked || source.pricingRoute === 'MANUAL_QUOTE';
          const original = initialDraft(source);
          const changed = JSON.stringify(draft) !== JSON.stringify(original);
          const options = listOrderChangeSpecificationOptions({
            sourceItem: source,
            products: props.products,
          });
          return <DraftItemSection key={draft.id} {...{
            draft, figure: orderItemFigure(source), stylesLocked, updateDraft,
            changed, locked, original,
            source, options, factsLocked,
            props, fileButtonRef, setFilesFor, detailsButtonRef,
            setDetailsFor,
          }} />;
        })}
        {props.canModify && !props.sampleOrder ? (
          <p className="text-xs text-muted-foreground">
            {props.status === 'DRAFT'
              ? '增加款式需要同时安排包装与设计文件，请'
              : '已提交工单的新款需要独立上传设计图与生产文件，请'}
            <Link href="/orders/new" className="ml-1 underline underline-offset-2">
              新建完整工单
            </Link>
            。
          </p>
        ) : null}
        {props.items.length > 0 && !props.productionLocked && !props.sampleOrder ? (
          <p className="text-xs text-muted-foreground">
            修改工艺、纸张或删除已有款式，请新建工单。
          </p>
        ) : null}
      </CardContent>
    </Card>
  );
}

type RenderDraftItemOptions = {
  draft: DraftItem;
  figure: number;
  stylesLocked: boolean;
  updateDraft: (id: string, changes: Partial<DraftItem>) => void;
  changed: boolean;
  locked: boolean;
  original: DraftItem;
  source: AdminEditorItem;
  options: OrderChangeSpecificationOption[];
  factsLocked: boolean;
  props: Props;
  fileButtonRef: React.RefObject<HTMLButtonElement | null>;
  setFilesFor: React.Dispatch<React.SetStateAction<string | null>>;
  detailsButtonRef: React.RefObject<HTMLButtonElement | null>;
  setDetailsFor: React.Dispatch<React.SetStateAction<string | null>>;
};

function DraftItemSection({
  draft,
  figure,
  stylesLocked,
  updateDraft,
  changed,
  locked,
  original,
  source,
  options,
  factsLocked,
  props,
  fileButtonRef,
  setFilesFor,
  detailsButtonRef,
  setDetailsFor,
}: RenderDraftItemOptions) {
  const savedFoil = { front: source.frontFoilColors, back: source.backFoilColors };
  const foilPicker = {
    pricingRoute: source.pricingRoute, saved: savedFoil, selected: draft,
    catalog: props.foilColors ?? [], disabled: factsLocked,
  };
  return (
    <section key={draft.id} className={styles.item} aria-label={`第 ${figure} 款`}>
      <DraftItemHeaderSection {...{
        figure, draft, stylesLocked, updateDraft,
        changed, locked, original,
      }} />
      <div className={styles.fields}>
        <EditorField label="工艺">
          <div className="flex min-h-11 items-center text-sm">
            {ORDER_PRICING_ROUTE_LABELS[source.pricingRoute]}
          </div>
        </EditorField>
        <EditorField label="纸张">
          <div className="flex min-h-11 items-center text-sm">
            {source.paperType ? paperDisplayLabel(externalPriceBusinessText(source.paperType)) : '未记录'}{' '}
            {source.paperWeightGsm &&
            !paperNameIncludesWeight(source.paperType ?? '', source.paperWeightGsm)
              ? `${source.paperWeightGsm}g`
              : ''}
          </div>
        </EditorField>
        <EditorField
          label="规格"
          htmlFor={`spec-${draft.id}`}
          before={
            draft.specification !== original.specification
              ? externalPriceBusinessText(original.specification)
              : undefined
          }
        >
          <NativeSelect
            id={`spec-${draft.id}`}
            value={
              options.find(
                (option) =>
                  option.productId === draft.productId &&
                  option.specification === draft.specification,
              )?.selectionKey ?? ''
            }
            disabled={factsLocked || !options.length}
            onChange={(event) => {
              const option = options.find((item) => item.selectionKey === event.target.value);
              if (option)
                updateDraft(draft.id, {
                  productId: option.productId,
                  specification: option.specification,
                });
            }}
            className="w-full min-w-0"
          >
            {!options.some(
              (option) =>
                option.productId === draft.productId &&
                option.specification === draft.specification,
            ) ? (
              <option value="">{externalPriceBusinessText(draft.specification) || '未记录'}</option>
            ) : null}
            {options.map((option) => (
              <option key={option.selectionKey} value={option.selectionKey}>
                {externalPriceBusinessText(option.specification)}
              </option>
            ))}
          </NativeSelect>
        </EditorField>
        <EditorField
          label="数量（个）"
          htmlFor={`qty-${draft.id}`}
          before={draft.quantity !== original.quantity ? original.quantity : undefined}
        >
          <Input
            id={`qty-${draft.id}`}
            type="number"
            inputMode="numeric"
            min={1}
            max={9999999}
            step={1}
            value={draft.quantity}
            disabled={factsLocked}
            onChange={(event) => updateDraft(draft.id, { quantity: event.target.value })}
          />
        </EditorField>
        <EditorField
          label="包装（个/包）"
          htmlFor={`pack-${draft.id}`}
          before={draft.pack !== original.pack ? original.pack : undefined}
        >
          <Input
            id={`pack-${draft.id}`}
            type="number"
            inputMode="numeric"
            min={1}
            max={9999999}
            step={1}
            value={draft.pack}
            placeholder="未记录"
            disabled={factsLocked || !source.packagingEditable}
            onChange={(event) => updateDraft(draft.id, { pack: event.target.value })}
          />
        </EditorField>
        <EditorField label="正面烫金">
          <OrderItemFoilSidePicker
            {...foilPicker}
            side="front"
            label={`第 ${figure} 款正面烫金`}
            onChange={(front) => updateDraft(draft.id, { front })}
          />
        </EditorField>
        <EditorField label="反面烫金">
          <OrderItemFoilSidePicker
            {...foilPicker}
            side="back"
            label={`第 ${figure} 款反面烫金`}
            onChange={(back) => updateDraft(draft.id, { back })}
          />
        </EditorField>
      </div>
      {!props.sampleOrder && isPlainColorPrint(source.pricingRoute, savedFoil) ? (
        <p className="mt-2 text-xs text-muted-foreground">
          纯彩印不含烫金；如需新增烫金工艺，请新建对应工单。
        </p>
      ) : null}
      {!props.sampleOrder && !source.packagingEditable ? (
        <p className="mt-2 text-xs text-muted-foreground">
          分袋记录缺失或存在多组分货，当前不能直接修改每包数量。
        </p>
      ) : null}
      {!props.sampleOrder && source.pricingRoute === 'MANUAL_QUOTE' ? (
        <p className="mt-2 text-xs text-muted-foreground">
          历史人工报价款仅可修改名称；其他生产参数请核对后新建完整工单。
        </p>
      ) : null}
      <div className="mt-2 flex flex-wrap gap-2">
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={(event) => {
            fileButtonRef.current = event.currentTarget;
            setFilesFor(source.id);
          }}
        >
          <FileImage className="size-3.5" />
          设计图 {source.designs.filter((design) => design.fileType === 'IMAGE').length}
        </Button>
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={(event) => {
            fileButtonRef.current = event.currentTarget;
            setFilesFor(source.id);
          }}
        >
          <FileType className="size-3.5" />
          CDR {source.designs.filter((design) => design.fileType === 'CDR').length}
        </Button>
      </div>
      <div className="mt-1 flex flex-wrap items-center justify-between gap-x-3 text-xs">
        {source.details ? (
          <Button
            type="button"
            variant="ghost"
            className="px-1 text-xs text-muted-foreground"
            onClick={(event) => {
              detailsButtonRef.current = event.currentTarget;
              setDetailsFor(source.id);
            }}
          >
            更多生产信息
          </Button>
        ) : (
          <span />
        )}
        <p className="ml-auto py-2 text-right">
          <span className="mr-2 text-muted-foreground">
            {changed ? '修改前加工费' : '本款加工费'}
          </span>
          <span className="font-medium tabular-nums">
            {source.subtotal === null ? '待核定' : formatMoney(source.subtotal)}
          </span>
        </p>
      </div>
    </section>
  );
}

type RenderDraftItemHeaderOptions = {
  figure: number;
  draft: DraftItem;
  stylesLocked: boolean;
  updateDraft: (id: string, changes: Partial<DraftItem>) => void;
  changed: boolean;
  locked: boolean;
  original: DraftItem;
};

function DraftItemHeaderSection({
  figure,
  draft,
  stylesLocked,
  updateDraft,
  changed,
  locked,
  original,
}: RenderDraftItemHeaderOptions) {
  return (
    <div className={styles.itemHeader}>
      <span className="shrink-0 text-sm text-muted-foreground tabular-nums">
        {figure}
      </span>
      <Input
        aria-label={`第 ${figure} 款名称`}
        value={draft.name}
        maxLength={64}
        disabled={stylesLocked}
        onChange={(event) => updateDraft(draft.id, { name: event.target.value })}
        className="min-w-0 flex-1 border-transparent bg-transparent px-1 font-semibold shadow-none hover:border-input focus-visible:border-input"
      />
      {changed ? (
        <span className="shrink-0 text-xs text-primary">
          已改
        </span>
      ) : null}
      {changed ? (
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="size-11 shrink-0"
          disabled={locked}
          aria-label={`还原第 ${figure} 款`}
          onClick={() => updateDraft(draft.id, original)}
        >
          <RotateCcw className="size-4" />
        </Button>
      ) : null}
    </div>
  );
}

function EditorField({
  label,
  htmlFor,
  before,
  children,
}: {
  label: string;
  htmlFor?: string;
  before?: string;
  children: ReactNode;
}) {
  return (
    <div className="min-w-0 space-y-1.5">
      <Label htmlFor={htmlFor}>
        {label}
      </Label>
      {children}
      {before !== undefined ? (
        <p className="break-words text-xs text-muted-foreground">
          原：{before || '未填写'}
        </p>
      ) : null}
    </div>
  );
}

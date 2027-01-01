'use client';

import type { OrderCreationLifecycle } from './order-creation-editor';
import type { SampleOrderFormState, SampleOrderContext, SavedSampleDraft } from './sample-order-types';
export type { SampleOrderFormState, SampleOrderContext } from './sample-order-types';
import { useCallback, useId, useRef, useState } from 'react';
import { useOrderCompletion, useOrderLeaveNavigation } from './order-creation-leave';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { createOrderAction, findCreatedOrdersAction, submitOrderAction } from '@/actions/order';
import { quoteSampleOrderAction } from '@/actions/create-order-quote';
import type { CreatedOrderMatch } from '@/lib/order/submission-result';
import { createOrderSchema, type CreateOrderInput } from '@/lib/auth/schemas';
import type { SampleOrderQuote } from '@/lib/order/sample-order';
import { createBlankItem } from '@/lib/order/order-item-configuration';
import { buildExternalCreateOrderPayload } from '@/lib/order/external-create-order-payload';
import { ZTO_PROVINCE_OPTIONS } from '@/lib/price/external-order-charges';
import { formatMoney } from '@/lib/dashboard/format';
import { cn } from '@/lib/utils';
import { Button, buttonVariants } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { NativeSelect } from '@/components/ui/native-select';
import { Textarea } from '@/components/ui/textarea';
import { ReceiverAddressPasteField } from './ReceiverAddressPasteField';
import { BillingProvinceMessage, billingProvinceA11yProps } from './BillingProvinceMessage';
import { checkBillingProvince } from '@/lib/order/receiver-address-paste';
import { Card } from '@/components/ui/card';
import { Checkbox } from '@/components/ui/checkbox';
import { ActionNotice, callFailureMessage, reloginLink } from '@/components/ui-business';
import { SavedItemDesigns } from './SavedItemDesigns';
import type { ExternalSalesAccountOption } from '@/lib/order/external-sales-association';
import { ADMIN_EXTERNAL_SALES_REQUIRED_MESSAGE } from '@/lib/order/settlement';
import { NoExternalSalesEmptyState } from './NoExternalSalesEmptyState';
import { SampleExternalSalesField } from './SampleExternalSalesField';

const emptySampleContext: SampleOrderContext = {
  externalSalesUserId: null, promisedDate: null, isUrgent: false,
  expressCode: null, customName: undefined, packageRequirement: null,
};
type SampleOrderFormProps = {
  lifecycle?: OrderCreationLifecycle;
  canEditFees?: boolean;
  context?: SampleOrderContext;
  /** 管理员代建时传入（可为空数组）；外部销售本人建单时不传。 */
  externalSalesAccounts?: readonly ExternalSalesAccountOption[];
  onContextChange?: (context: SampleOrderContext) => void;
  purpose: 'SAMPLE_SHIPMENT' | 'PROOF';
  item?: CreateOrderInput['items'][number];
  /** 款式有停用的材料或颜色时传入：核对费用和保存都改为定位到需要重选的选项。 */
  onReselectItem?: () => void;
  value: SampleOrderFormState;
  onChange: (value: SampleOrderFormState) => void;
  draft: SavedSampleDraft | null;
  onDraftChange: (value: SavedSampleDraft) => void;
  /** 返回本张工单固定的建单编号；没有收到保存结果时继续沿用，不会重复建单。 */
  beginSubmission: () => string;
  /** 保留当前内容，换成新的建单编号。 */
  onSaveAsNew?: () => void;
  onComplete: () => void;
  /** 保存或提交工单期间为 true。 */
  onBusyChange?: (busy: boolean) => void;
  /** 打样设计文件上传或删除期间为 true。 */
  onUploadingChange?: (uploading: boolean) => void;
};

/** 寄样品只有名称和数量，没有材料与工艺。 */
function sampleShipmentItem(name: string, quantity: string): CreateOrderInput['items'][number] {
  return {
    ...createBlankItem([]),
    name,
    quantity: Number(quantity),
    pricingRoute: 'MANUAL_QUOTE',
    pack: null,
    crafts: [],
    frontFoilColors: [],
    backFoilColors: [],
    foilColors: [],
    foilTechnique: 'NONE',
    hasLocalFoil: null,
  };
}

function completeSavedSample(
  draft: SavedSampleDraft, intent: 'draft' | 'submit' | 'fees',
  lifecycle: OrderCreationLifecycle | undefined, onComplete: () => void, navigate: (url: string) => void,
) {
  lifecycle?.onCompleted({ orderId: draft.orderId, orderNo: draft.orderId, intent });
  // 样品完成后一律清除本机的填写内容和用途；批量建单只是不跳转。
  onComplete();
  if (lifecycle?.retainResult && intent !== 'fees') return;
  navigate(`/orders/${draft.orderId}${intent === 'fees' ? '#admin-fee-editor' : ''}`);
}

export function SampleOrderForm({
  lifecycle,
  purpose,
  item,
  onReselectItem,
  value,
  onChange,
  draft,
  onDraftChange,
  beginSubmission,
  onSaveAsNew,
  onComplete,
  onBusyChange,
  onUploadingChange,
  context,
  canEditFees = false,
  externalSalesAccounts,
  onContextChange,
}: SampleOrderFormProps) {
  const uid = useId();
  const router = useRouter();
  const leave = useOrderLeaveNavigation();
  const [completion, setCompletion] = useState<{ draft: SavedSampleDraft; intent: 'draft' | 'submit' | 'fees' } | null>(null);
  const [earlierOrder, setEarlierOrder] = useState<CreatedOrderMatch | null>(null);
  const {
    name,
    quantity,
    receiverName,
    receiverPhone,
    receiverAddress,
    province,
    packing,
    collect,
    remark,
  } = value;
  const [quote, setQuote] = useState<SampleOrderQuote | null>(null);
  const [quotedFacts, setQuotedFacts] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [uploading, setUploading] = useState(false);
  // 上传状态同时上报离开保护，上传中不能离开（离开会卸载上传进度）。
  const onEntryUploadingChange = lifecycle?.onUploadingChange;
  const reportUploading = useCallback((value: boolean) => {
    setUploading(value);
    onUploadingChange?.(value);
    onEntryUploadingChange?.(value);
  }, [onUploadingChange, onEntryUploadingChange]);
  function reportSaving(value: boolean) {
    setBusy(value);
    onBusyChange?.(value);
    lifecycle?.onBusyChange?.(value);
  }
  const [salesError, setSalesError] = useState<string | null>(null);
  const salesField = useRef<HTMLSelectElement>(null);
  const facts = {
    purpose,
    customName: purpose === 'PROOF' ? context?.customName || item?.name : name,
    samplePackagingRuleCode:
      purpose === 'SAMPLE_SHIPMENT' ? packing || null : null,
    externalSalesUserId: context?.externalSalesUserId ?? null,
    promisedDate: context?.promisedDate ?? null,
    receiverName,
    receiverPhone,
    receiverAddress,
    destinationProvince: province || null,
    expressCode: context?.expressCode ?? null,
    packageRequirement: context?.packageRequirement ?? null,
    remark,
    isUrgent: context?.isUrgent ?? false,
    isSfCollect: collect,
    items: [purpose === 'PROOF' ? item : sampleShipmentItem(name, quantity)],
    additionalShipments: [],
    packagingGroups:
      purpose === 'PROOF'
        ? [
            {
              name: null,
              mode: 'SINGLE_STYLE',
              itemUnitsPerBag: [1],
              actualBagCount: item?.quantity ?? 1,
            },
          ]
        : [],
  };
  const factsKey = JSON.stringify(facts);
  const currentQuote = quotedFacts === factsKey ? quote : null;
  function input() {
    if (onReselectItem) {
      setError(null);
      onReselectItem();
      return null;
    }
    const parsed = createOrderSchema.safeParse(facts);
    if (!receiverName.trim() || !receiverPhone.trim()) {
      setError('请填写收货人和手机号');
      return null;
    }
    if (!parsed.success) {
      setError(parsed.error.issues.map((issue) => issue.message).join('；'));
      return null;
    }
    return parsed.data;
  }
  async function preview() {
    const data = input();
    if (!data) return;
    setBusy(true);
    setError(null);
    try {
      const result = await quoteSampleOrderAction(data);
      if (result.status === 'success') {
        setQuote(result.quote);
        setQuotedFacts(factsKey);
      } else setError(result.message);
    } catch {
      setError(await callFailureMessage('报价暂时不可用，请重试'));
    } finally {
      setBusy(false);
    }
  }
  async function create() {
    // 业主 2026-09-24：管理员代建的寄样品 / 打样同样必须归属外部销售。
    if (externalSalesAccounts && !context?.externalSalesUserId) {
      setSalesError(ADMIN_EXTERNAL_SALES_REQUIRED_MESSAGE);
      salesField.current?.focus();
      return;
    }
    const data = input();
    if (!data || !currentQuote) return;
    reportSaving(true);
    setError(null);
    try {
      const clientSubmissionId = beginSubmission();
      const result = await createOrderAction(
        null,
        {
          ...buildExternalCreateOrderPayload({ ...data, clientSubmissionId }),
          ...(context?.externalSalesUserId ? { externalSalesUserId: context.externalSalesUserId } : {}),
        },
      );
      if (result.status !== 'success') {
        if (result.status === 'invalid') setSalesError(result.fieldErrors.externalSalesUserId?.[0] ?? null);
        const earlier = result.status === 'error' ? await findEarlierOrder(clientSubmissionId) : null;
        setEarlierOrder(earlier);
        if (earlier) return;
        setError(
          result.status === 'error'
            ? result.message
            : Object.values(result.fieldErrors).flat().join('；'),
        );
        return;
      }
      setEarlierOrder(null);
      lifecycle?.onCreated({ orderId: result.orderId, orderNo: result.orderNo, intent: 'draft' });
      onDraftChange({ orderId: result.orderId, itemIds: result.itemIds });
    } catch {
      setError(await callFailureMessage('没有收到保存结果，工单可能已经保存。请再次点「保存工单」核对，不会多建工单。'));
    } finally {
      reportSaving(false);
    }
  }
  async function submit(editFees = false) {
    if (!draft || busy || uploading) return;
    reportSaving(true);
    setError(null);
    try {
      const result = await submitOrderAction(
        draft.orderId,
        quote?.quoteToken ?? null,
      );
      if (result.status === 'success') {
        setCompletion({ draft, intent: editFees ? 'fees' : 'submit' });
        return;
      }
      if (result.status === 'quote_changed') {
        setQuote({
          shippingAmount: null,
          packagingAmount: null,
          packagingOptions: [],
          errors: [],
          ...quote,
          quoteToken: result.quoteToken,
          knownTotal: result.quotedFee,
          total:
            result.quotedFeeCompleteness === 'COMPLETE'
              ? result.quotedFee
              : null,
        });
        setError(result.message);
      } else
        setError(
          result.status === 'error'
            ? result.message
            : Object.values(result.fieldErrors).flat().join('；'),
        );
    } catch {
      setError(await callFailureMessage());
    } finally {
      reportSaving(false);
    }
  }
  useOrderCompletion(completion, busy || uploading, (completed) => {
    setCompletion(null);
    // 只结束样品；同一张待建工单里的普通单可能还有没上传的设计文件。
    if (lifecycle?.submissionId) leave?.finishOrder(`${lifecycle.submissionId}:sample`);
    completeSavedSample(completed.draft, completed.intent, lifecycle, onComplete, (url) => {
      if (leave) leave.navigate(url);
      else router.push(url);
    });
  });
  function completeDraft() {
    if (!draft || busy || uploading || leave?.pending) return;
    setCompletion({ draft, intent: 'draft' });
  }
  if (externalSalesAccounts?.length === 0 && !draft) return <NoExternalSalesEmptyState />;
  return (
    <Card
      className={
        purpose === 'SAMPLE_SHIPMENT'
          ? 'min-w-0 gap-4 border-0 p-0 shadow-none'
          : 'min-w-0 gap-4 p-4 sm:p-5'
      }
    >
      <h2 className="text-lg font-semibold">
        {purpose === 'PROOF' ? '打样工单' : '寄样品工单'}
      </h2>
      {!draft ? (
        <>
          {externalSalesAccounts ? <SampleExternalSalesField ref={salesField} accounts={externalSalesAccounts}
            value={context?.externalSalesUserId ?? null} error={salesError} disabled={busy}
            onChange={(externalSalesUserId) => {
              setSalesError(null);
              onContextChange?.({ ...emptySampleContext, ...context, externalSalesUserId });
            }} /> : null}
          <SampleOrderFields
            uid={uid}
            purpose={purpose}
            value={value}
            onChange={onChange}
            busy={busy}
            packagingOptions={quote?.packagingOptions ?? []}
          />
          {currentQuote ? <SampleQuoteSummary purpose={purpose} quote={currentQuote} /> : null}
          <Button
            type="button"
            variant="outline"
            disabled={busy}
            onClick={() => void preview()}
          >
            {busy ? '正在处理…' : '核对费用'}
          </Button>
          <Button
            type="button"
            disabled={busy || !currentQuote}
            onClick={() => void create()}
          >
            保存工单
          </Button>
          {earlierOrder ? <EarlierOrderNotice order={earlierOrder} disabled={busy}
            onNavigate={leave?.guard(`/orders/${earlierOrder.orderId}`)}
            onSaveAsNew={onSaveAsNew && (() => { setEarlierOrder(null); onSaveAsNew(); })} /> : null}
        </>
      ) : (
        <>
          {purpose === 'PROOF' ? (
            <SavedItemDesigns
              orderId={draft.orderId}
              orderItemId={draft.itemIds[0]!}
              onBusyChange={reportUploading}
            />
          ) : null}
          <p className="text-sm">
            {quote?.total == null
              ? '费用待核价'
              : `合计 ${formatMoney(quote?.total ?? '0')}`}
          </p>
          {canEditFees ? <Button type="button" variant="outline" disabled={busy || uploading} onClick={() => void submit(true)}>提交并编辑收费</Button> : null}
          <Button
            type="button"
            disabled={busy || uploading}
            onClick={() => void submit()}
          >
            {busy ? '正在提交…' : '提交工单'}
          </Button>
          <Button
            type="button"
            variant="outline"
            disabled={busy || uploading || leave?.pending}
            onClick={completeDraft}
          >
            {lifecycle?.retainResult ? '保存并继续下一张' : '查看已保存工单'}
          </Button>
        </>
      )}
      {error ? <ActionNotice tone="error" title={error} action={reloginLink(error)} /> : null}
    </Card>
  );
}

/** 按建单编号核对之前的请求是否已经建好工单；核对不到时按原提示处理。 */
async function findEarlierOrder(submissionId: string): Promise<CreatedOrderMatch | null> {
  const matches = await findCreatedOrdersAction([submissionId]).catch(() => []);
  return matches[0] ?? null;
}

/** 上次保存已经建好工单，本页内容后来又改过时的说明和入口。 */
function EarlierOrderNotice({ order, disabled, onNavigate, onSaveAsNew }: {
  order: CreatedOrderMatch;
  disabled: boolean;
  onNavigate?: (event: { preventDefault(): void }) => void;
  onSaveAsNew?: () => void;
}) {
  return (
    <ActionNotice
      tone="warning"
      title={`工单 ${order.orderNo} 上次已经保存，这次修改的内容没有写入`}
      description="请打开工单核对，需要调整时在工单里修改。"
      action={
        <div className="flex flex-wrap gap-2">
          <Link href={`/orders/${order.orderId}`} onNavigate={onNavigate} className={cn(buttonVariants({ variant: 'outline' }), 'min-h-11')}>
            打开工单
          </Link>
          {onSaveAsNew ? (
            <Button type="button" variant="outline" className="min-h-11" disabled={disabled} onClick={onSaveAsNew}>
              按当前内容另建工单
            </Button>
          ) : null}
        </div>
      }
    />
  );
}

function SampleOrderFields({
  uid,
  purpose,
  value,
  onChange,
  busy,
  packagingOptions,
}: {
  uid: string;
  purpose: 'SAMPLE_SHIPMENT' | 'PROOF';
  value: SampleOrderFormState;
  onChange: (value: SampleOrderFormState) => void;
  busy: boolean;
  packagingOptions: SampleOrderQuote['packagingOptions'];
}) {
  const {
    name,
    quantity,
    receiverName,
    receiverPhone,
    receiverAddress,
    province,
    packing,
    collect,
    remark,
  } = value;
  function change<K extends keyof SampleOrderFormState>(
    key: K,
    next: SampleOrderFormState[K],
  ) {
    onChange({ ...value, [key]: next });
  }
  // 打样和顺丰到付不按省份计算快递费。
  const provinceCheck = purpose === 'SAMPLE_SHIPMENT' && !collect
    ? checkBillingProvince(receiverAddress, province)
    : null;
  return (
    <fieldset
      disabled={busy}
      className={
        purpose === 'SAMPLE_SHIPMENT'
          ? 'grid min-w-0 gap-4 sm:grid-cols-2'
          : 'min-w-0 space-y-4'
      }
    >
      {purpose === 'SAMPLE_SHIPMENT' ? (
        <>
          <div className="space-y-2">
            <Label htmlFor={`${uid}-name`}>样品名称</Label>
            <Input
              id={`${uid}-name`}
              value={name}
              onChange={(e) => change('name', e.target.value)}
            />
          </div>
          <div className="space-y-2">
            <Label htmlFor={`${uid}-quantity`}>样品数量</Label>
            <Input
              id={`${uid}-quantity`}
              type="number"
              min={1}
              step={1}
              value={quantity}
              onChange={(e) => change('quantity', e.target.value)}
            />
          </div>
        </>
      ) : null}
      <ReceiverAddressPasteField
        id={`${uid}-address`}
        label="收货地址"
        className={purpose === 'SAMPLE_SHIPMENT' ? 'sm:col-span-2' : undefined}
        value={receiverAddress}
        onChange={(next, change) =>
          onChange({
            ...value,
            receiverAddress: next,
            receiverName: change.resolve('receiverName', value.receiverName),
            receiverPhone: change.resolve('receiverPhone', value.receiverPhone),
            province: change.resolveBillingProvince(value.province),
          })
        }
      />
      <div className="space-y-2">
        <Label htmlFor={`${uid}-receiver`}>收货人</Label>
        <Input
          id={`${uid}-receiver`}
          value={receiverName}
          onChange={(e) => change('receiverName', e.target.value)}
        />
      </div>
      <div className="space-y-2">
        <Label htmlFor={`${uid}-phone`}>手机号</Label>
        <Input
          id={`${uid}-phone`}
          type="tel"
          value={receiverPhone}
          onChange={(e) => change('receiverPhone', e.target.value)}
        />
      </div>
      <div className="space-y-2">
        <Label htmlFor={`${uid}-province`}>收件省份</Label>
        <NativeSelect
          id={`${uid}-province`}
          value={province}
          {...billingProvinceA11yProps(`${uid}-province`, provinceCheck)}
          onChange={(e) => change('province', e.target.value)}
        >
          <option value="">请选择省份</option>
          {ZTO_PROVINCE_OPTIONS.map((value) => (
            <option key={value} value={value}>
              {value}
            </option>
          ))}
        </NativeSelect>
        <BillingProvinceMessage fieldId={`${uid}-province`} check={provinceCheck} />
      </div>
      {purpose === 'SAMPLE_SHIPMENT' ? (
        <>
          <div className="space-y-2">
            <Label htmlFor={`${uid}-packing`}>包装规格</Label>
            <NativeSelect
              id={`${uid}-packing`}
              value={packing}
              onChange={(e) => change('packing', e.target.value)}
            >
              <option value="">最小包装</option>
              {/* 恢复草稿后还没有包装列表；缺少对应选项时浏览器会显示成第一项。 */}
              {packing && !packagingOptions.some((option) => option.code === packing) ? (
                <option value={packing}>原来选的包装，核对费用后显示规格</option>
              ) : null}
              {packagingOptions.map((option) => (
                <option key={option.code} value={option.code}>
                  {option.label} · {formatMoney(option.amount)}
                </option>
              ))}
            </NativeSelect>
          </div>
          <div className="col-span-full flex min-h-11 items-center gap-1">
            <Checkbox
              className="-ml-3"
              id={`${uid}-collect`}
              checked={collect}
              onCheckedChange={(value) => change('collect', value === true)}
            />
            <Label htmlFor={`${uid}-collect`}>顺丰到付</Label>
          </div>
        </>
      ) : null}
      <div className="space-y-2">
        <Label htmlFor={`${uid}-remark`}>
          {purpose === 'PROOF' ? '打样要求' : '备注'}
        </Label>
        <Textarea
          id={`${uid}-remark`}
          value={remark}
          onChange={(e) => change('remark', e.target.value)}
        />
      </div>
    </fieldset>
  );
}

function SampleQuoteSummary({ purpose, quote }: { purpose: 'SAMPLE_SHIPMENT' | 'PROOF'; quote: SampleOrderQuote }) {
  return (
    <div role="status" className="space-y-2 text-sm">
      {purpose === 'SAMPLE_SHIPMENT' ? (
        <dl className="space-y-2">
          <div className="flex justify-between">
            <dt>快递费</dt>
            <dd>
              {quote.shippingAmount === null
                ? '待核价'
                : formatMoney(quote.shippingAmount)}
            </dd>
          </div>
          <div className="flex justify-between">
            <dt>包装费</dt>
            <dd>
              {quote.packagingAmount === null
                ? '待核价'
                : formatMoney(quote.packagingAmount)}
            </dd>
          </div>
        </dl>
      ) : null}
      <p className="text-xl font-semibold">
        {quote.total === null
          ? '待核价'
          : formatMoney(quote.total)}
      </p>
      {purpose === 'PROOF' ? (
        <p className="text-muted-foreground">整单总价由管理员填写</p>
      ) : quote.shippingAmount === null ? (
        <p className="text-muted-foreground">
          请在发货前补齐计费重量并核定快递费
        </p>
      ) : null}
    </div>
  );
}

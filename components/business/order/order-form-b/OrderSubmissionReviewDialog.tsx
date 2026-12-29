'use client';

import { OrderRemark } from '../OrderRemark';

import { useId, type ReactNode } from 'react';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from '@/components/ui/dialog';
import { MetaList } from '@/components/ui-business';
import { cn } from '@/lib/utils';
import type { PreparedDesignFile } from '../design-upload-client';
import { LocalDesignImagePreview } from '../LocalDesignImagePreview';

export type OrderSubmissionReviewFact = {
  label: string;
  critical?: boolean;
};

export type OrderSubmissionReviewArtwork = {
  name: string;
  meta?: string;
  missing?: boolean;
  previewImage?: PreparedDesignFile;
};

export type OrderSubmissionReviewItem = {
  id: string;
  number: number;
  quantityLabel: string;
  quantityInWords?: string;
  quantityUnit?: string;
  quantityDetail?: string;
  specification: string;
  dimensions?: string;
  materialSummary: string;
  specificationWarning?: string;
  processSummary: ReactNode;
  facts?: readonly OrderSubmissionReviewFact[];
  artwork: OrderSubmissionReviewArtwork;
  amountLabel: string;
  manualQuoteReasons?: readonly string[];
};

export type OrderSubmissionReviewReceiver = {
  name: string;
  phone: string;
  address: string;
  quantityLabel?: string;
};

export type OrderSubmissionReviewCharge = {
  label: string;
  amountLabel: string;
  detail?: string;
  note?: string;
};

export type OrderSubmissionReviewContentProps = {
  orderName: string;
  remark?: string | null;
  items: readonly OrderSubmissionReviewItem[];
  receiver: OrderSubmissionReviewReceiver;
  additionalReceivers?: readonly OrderSubmissionReviewReceiver[];
  cartonCharge?: OrderSubmissionReviewCharge;
  shippingCharge?: OrderSubmissionReviewCharge;
  feeDetails?: ReactNode;
  totalLabel: string;
  totalRequiresManualQuote?: boolean;
  totalNote?: string;
  /** 固定显示在操作按钮上方的处理结果，不随内容滚动。 */
  notice?: ReactNode;
  backLabel?: string;
  confirmLabel?: string;
  confirmPendingLabel?: string;
  confirmPending?: boolean;
  confirmDisabled?: boolean;
  className?: string;
  onBack: () => void;
  onConfirm: () => void;
};

export type OrderSubmissionReviewDialogProps =
  OrderSubmissionReviewContentProps & {
    open: boolean;
    onOpenChange: (open: boolean) => void;
  };

function ReviewWarning({ children }: { children: ReactNode }) {
  return (
    <p className="mt-2 flex items-start gap-1.5 text-xs font-medium leading-relaxed text-destructive">
      <span
        aria-hidden="true"
        className="mt-0.5 flex size-3.5 shrink-0 items-center justify-center rounded-full bg-destructive text-xs text-background"
      >
        ?
      </span>
      <span>{children}</span>
    </p>
  );
}

export function OrderSubmissionReviewContent({
  orderName,
  remark,
  items,
  receiver,
  additionalReceivers = [],
  cartonCharge,
  shippingCharge,
  feeDetails,
  totalLabel,
  totalRequiresManualQuote = false,
  totalNote,
  notice,
  backLabel = '返回修改',
  confirmLabel = '确认无误，提交',
  confirmPendingLabel = '正在提交…',
  confirmPending = false,
  confirmDisabled = false,
  className,
  onBack,
  onConfirm,
}: OrderSubmissionReviewContentProps) {
  const headingId = useId();
  const multiItem = items.length > 1;

  return (
    <div
      data-slot="order-submission-review"
      aria-labelledby={headingId}
      className={cn(
        'flex min-h-0 flex-1 flex-col overflow-hidden bg-card text-card-foreground',
        className,
      )}
    >
      <header className="shrink-0 border-b px-5 pb-4 pt-5 sm:px-6">
        <h2 id={headingId} className="text-lg font-semibold">
          提交前复核
        </h2>
        <p className="admin-wrap-anywhere mt-1 text-sm">{orderName}</p>
      </header>

      <div role="region" aria-label="工单复核内容" tabIndex={0} className="min-h-0 flex-1 overflow-y-auto px-5 py-5 outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring sm:px-6">
        {remark?.trim() ? <div className="mb-6"><OrderRemark remark={remark} /></div> : null}
        {items.map((item) => {
          const manualQuote = Boolean(item.manualQuoteReasons?.length);
          return (
            <section
              key={item.id}
              aria-labelledby={`${headingId}-${item.id}`}
              className="mb-6 last:mb-0"
            >
              <h3
                id={`${headingId}-${item.id}`}
                className="mb-3 text-sm font-semibold"
              >
                {multiItem
                  ? `第 ${item.number} 款 / 共 ${items.length} 款`
                  : '请重点核对这两项'}
              </h3>

              <div className="mb-4 grid grid-cols-1 gap-4 min-[480px]:grid-cols-2">
                <div className="rounded-xl bg-muted/50 p-3.5">
                  <p className="text-sm text-muted-foreground">
                    数量
                  </p>
                  <p className="mt-1 text-3xl font-semibold leading-none tracking-tight">
                    {item.quantityLabel}
                    <span className="ml-1 text-sm font-medium tracking-normal">
                      {item.quantityUnit ?? '个'}
                    </span>
                  </p>
                  {item.quantityInWords ? (
                    <p className="mt-1.5 text-sm font-medium">
                      {item.quantityInWords}
                    </p>
                  ) : null}
                  {item.quantityDetail ? (
                    <p className="mt-1 text-xs text-muted-foreground">
                      {item.quantityDetail}
                    </p>
                  ) : null}
                </div>

                <div
                  data-review-warning={
                    item.specificationWarning ? 'specification' : undefined
                  }
                  className={cn(
                    'rounded-xl p-3.5',
                    item.specificationWarning ? 'bg-destructive/5' : 'bg-muted/50',
                  )}
                >
                  <p className="text-sm text-muted-foreground">
                    规格
                  </p>
                  <p className="mt-1 text-3xl font-semibold leading-none tracking-tight">
                    {item.specification}
                  </p>
                  {item.dimensions ? (
                    <p className="mt-1.5 text-sm font-medium">
                      {item.dimensions}
                    </p>
                  ) : null}
                  <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
                    {item.materialSummary}
                  </p>
                  {item.specificationWarning ? (
                    <ReviewWarning>{item.specificationWarning}</ReviewWarning>
                  ) : null}
                </div>
              </div>

              <div className="text-sm leading-relaxed">
                {item.processSummary}
              </div>
              {item.facts && item.facts.length > 0 ? (
                <ul className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-sm" aria-label="工艺确认项">
                  {item.facts.map((fact) => (
                    <li
                      key={fact.label}
                      className={fact.critical ? 'font-medium text-destructive' : 'text-muted-foreground'}
                    >
                      {fact.label}
                    </li>
                  ))}
                </ul>
              ) : null}

              <div className="mt-3 flex items-center gap-3">
                <div
                  className={cn(
                    'flex size-12 shrink-0 items-center justify-center overflow-hidden rounded-md bg-muted text-xs font-medium',
                    item.artwork.missing && 'text-destructive',
                  )}
                >
                  {item.artwork.previewImage ? (
                    <LocalDesignImagePreview
                      image={item.artwork.previewImage}
                      alt={`第 ${item.number} 款设计图预览：${item.artwork.name}`}
                    />
                  ) : item.artwork.missing ? '缺图' : null}
                </div>
                <div className="min-w-0 flex-1">
                  <p className="break-words text-sm font-medium leading-snug">
                    {item.artwork.name}
                  </p>
                  {item.artwork.meta ? (
                    <p
                      className={cn(
                        'mt-1 text-xs text-muted-foreground',
                        item.artwork.missing && 'text-destructive',
                      )}
                    >
                      {item.artwork.meta}
                    </p>
                  ) : null}
                </div>
                {/* 有费用明细时金额只在明细里出现一次。 */}
                {feeDetails ? null : <p
                  className={cn(
                    'shrink-0 text-sm font-semibold tabular-nums',
                    manualQuote && 'text-primary',
                  )}
                >
                  {item.amountLabel}
                </p>}
              </div>
              {manualQuote ? (
                <div className="mt-3 rounded-md bg-primary/5 px-3 py-2 text-sm font-medium leading-relaxed text-primary">
                  人工核价：{item.manualQuoteReasons?.join('；')}
                </div>
              ) : null}
            </section>
          );
        })}

        {feeDetails ? <section aria-label="费用复核" className="mt-6">
          <h3 className="mb-3 text-sm font-semibold">费用明细</h3>
          {feeDetails}
        </section> : null}
        <section aria-labelledby={`${headingId}-shipping`} className="mt-6">
          <h3
            id={`${headingId}-shipping`}
            className="mb-3 text-sm font-semibold"
          >
            收货与快递
          </h3>
          {[receiver, ...additionalReceivers].map((entry, index) => (
            <address key={index} className="mb-3 break-words not-italic">
              {additionalReceivers.length > 0 ? <p className="text-sm font-semibold">地址 {index + 1}{entry.quantityLabel ? `，${entry.quantityLabel}` : ''}</p> : null}
              <p className="text-sm text-muted-foreground">
                <MetaList><span>{entry.name}</span><span>{entry.phone}</span></MetaList>
              </p>
              <p className="mt-0.5 text-sm font-medium leading-relaxed">
                {entry.address}
              </p>
            </address>
          ))}
          {cartonCharge || shippingCharge ? <dl className="mt-3 divide-y text-sm">
            {cartonCharge ? (
              <div className="flex items-start justify-between gap-4 py-2.5">
                <dt className="text-muted-foreground">
                  {cartonCharge.label}
                  {cartonCharge.detail ? `（${cartonCharge.detail}）` : ''}
                </dt>
                <dd className="shrink-0 font-semibold tabular-nums">
                  {cartonCharge.amountLabel}
                </dd>
              </div>
            ) : null}
            {shippingCharge ? <div className="flex items-start justify-between gap-4 py-2.5">
              <dt className="text-muted-foreground">
                {shippingCharge.label}
                {shippingCharge.detail ? `（${shippingCharge.detail}）` : ''}
                {shippingCharge.note ? (
                  <span className="mt-1 block text-xs">
                    {shippingCharge.note}
                  </span>
                ) : null}
              </dt>
              <dd className="shrink-0 font-semibold tabular-nums">
                {shippingCharge.amountLabel}
              </dd>
            </div> : null}
          </dl> : null}
        </section>

        <div className="mt-4 flex items-baseline justify-between gap-4 border-t pt-4">
          <span className="text-sm text-muted-foreground">合计</span>
          <strong
            className={cn(
              'text-right text-2xl font-bold tracking-tight tabular-nums',
              'whitespace-pre-line',
              totalRequiresManualQuote &&
                'max-w-xs text-sm leading-relaxed text-primary',
            )}
          >
            {totalLabel}
          </strong>
        </div>
        {totalNote ? (
          <p className="mt-2 text-xs text-muted-foreground">{totalNote}</p>
        ) : null}
      </div>

      {notice ? <div className="max-h-[40dvh] shrink-0 overflow-y-auto border-t px-5 py-3 sm:px-6">{notice}</div> : null}
      <footer className="sticky bottom-0 grid shrink-0 grid-cols-[1fr_1.6fr] gap-2.5 border-t bg-card px-5 py-3.5 sm:px-6">
        <Button
          type="button"
          variant="outline"
          className="min-h-11"
          disabled={confirmPending}
          onClick={onBack}
        >
          {backLabel}
        </Button>
        <Button
          type="button"
          className="min-h-11"
          disabled={confirmDisabled || confirmPending}
          onClick={onConfirm}
        >
          {confirmPending ? confirmPendingLabel : confirmLabel}
        </Button>
      </footer>
    </div>
  );
}

export function OrderSubmissionReviewDialog({
  open,
  onOpenChange,
  onBack,
  ...contentProps
}: OrderSubmissionReviewDialogProps) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        showCloseButton={false}
        className="left-1/2 top-4 flex max-h-[calc(100dvh-2rem)] max-w-2xl -translate-x-1/2 translate-y-0 flex-col gap-0 overflow-hidden p-0 sm:top-6"
      >
        <DialogTitle className="sr-only">
          提交前复核：{contentProps.orderName}
        </DialogTitle>
        <DialogDescription className="sr-only">
          重点核对数量、规格、文件和收货信息。
        </DialogDescription>
        <OrderSubmissionReviewContent
          {...contentProps}
          onBack={() => {
            onBack();
            onOpenChange(false);
          }}
        />
      </DialogContent>
    </Dialog>
  );
}

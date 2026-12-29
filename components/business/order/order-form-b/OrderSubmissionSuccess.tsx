'use client';

import { CircleCheck } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';

export type OrderSubmissionSuccessAction = {
  label: string;
  disabled?: boolean;
} & (
  | { type?: 'button'; onClick: () => void }
  | { type: 'submit'; onClick?: never }
);

export type OrderSubmissionSuccessProps = {
  orderNumber: string;
  title?: string;
  statusLabel: string;
  description?: string;
  manualQuote?: boolean;
  primaryAction: OrderSubmissionSuccessAction;
  secondaryAction?: OrderSubmissionSuccessAction;
  className?: string;
};

export function OrderSubmissionSuccess({
  orderNumber,
  title = '工单已提交',
  statusLabel,
  description,
  manualQuote = false,
  primaryAction,
  secondaryAction,
  className,
}: OrderSubmissionSuccessProps) {
  return (
    <section
      data-slot="order-submission-success"
      data-tone={manualQuote ? 'manual-quote' : 'default'}
      className={cn('mx-auto max-w-lg px-4 py-10 text-center', className)}
    >
      <div role="status" aria-live="polite">
        <CircleCheck aria-hidden="true" className="mx-auto size-10 text-success" />
        <h2 className="mt-4 text-2xl font-semibold tracking-tight">{title}</h2>
        <p className="mt-2 font-mono text-sm">
          {orderNumber}
        </p>
        <p
          className={cn(
            'mt-1 text-sm',
            manualQuote ? 'font-medium text-primary' : 'text-muted-foreground',
          )}
        >
          {statusLabel}
        </p>
        {description ? <p className="mx-auto mt-4 max-w-md text-sm leading-relaxed text-muted-foreground">
          {description}
        </p> : null}
      </div>
      <div
        className={cn(
          'mt-7 grid gap-2.5',
          secondaryAction ? 'grid-cols-1 min-[420px]:grid-cols-2' : 'grid-cols-1',
        )}
      >
        <Button
          type={primaryAction.type ?? 'button'}
          className="min-h-11 focus-visible:ring-offset-2 focus-visible:ring-offset-background"
          disabled={primaryAction.disabled}
          onClick={primaryAction.onClick}
        >
          {primaryAction.label}
        </Button>
        {secondaryAction ? (
          <Button
            type={secondaryAction.type ?? 'button'}
            variant="outline"
            className="min-h-11"
            disabled={secondaryAction.disabled}
            onClick={secondaryAction.onClick}
          >
            {secondaryAction.label}
          </Button>
        ) : null}
      </div>
    </section>
  );
}

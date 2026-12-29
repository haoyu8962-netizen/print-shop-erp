'use client';

import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { RequiredMark } from '@/components/business/form/RequiredMark';

type Props = {
  idPrefix?: string;
  receiverName: string | null;
  receiverPhone: string | null;
  nameField?: string;
  phoneField?: string;
  disabled?: boolean;
  required?: boolean;
  nameRequired?: boolean;
  phoneRequired?: boolean;
  reserveErrorSpace?: boolean;
  errors?: { receiverName?: string; receiverPhone?: string };
  onNameChange: (value: string) => void;
  onPhoneChange: (value: string) => void;
};

/** 新建和编辑共用。只显示表单中的值，不另存一份，避免页面显示与保存内容不同。 */
export function OrderReceiverContactFields({
  idPrefix = '',
  receiverName,
  receiverPhone,
  nameField = 'receiverName',
  phoneField = 'receiverPhone',
  disabled = false,
  required = false,
  nameRequired = required,
  phoneRequired = required,
  reserveErrorSpace = false,
  errors,
  onNameChange,
  onPhoneChange,
}: Props) {
  return (
    <div className="grid min-w-0 gap-4 sm:grid-cols-2">
      {(
        [
          {
            id: idPrefix ? `${idPrefix}-receiver-name` : nameField,
            name: nameField,
            label: '收件人',
            value: receiverName ?? '',
            required: nameRequired,
            error: errors?.receiverName,
            change: onNameChange,
            type: 'text',
            maxLength: 64,
          },
          {
            id: idPrefix ? `${idPrefix}-receiver-phone` : phoneField,
            name: phoneField,
            label: '收货电话',
            value: receiverPhone ?? '',
            required: phoneRequired,
            error: errors?.receiverPhone,
            change: onPhoneChange,
            type: 'tel',
            maxLength: 32,
          },
        ] as const
      ).map((field) => (
        <div key={field.id} className="min-w-0 space-y-1.5">
          <Label htmlFor={field.id} className="block">
            {field.label}
            {field.required ? (
              <RequiredMark />
            ) : null}
          </Label>
          <Input
            id={field.id}
            name={field.name}
            type={field.type}
            value={field.value}
            maxLength={field.maxLength}
            disabled={disabled}
            required={field.required}
            aria-required={field.required || undefined}
            aria-invalid={Boolean(field.error)}
            aria-describedby={field.error ? `${field.id}-error` : undefined}
            className="min-h-11"
            onChange={(event) => field.change(event.target.value)}
          />
          {field.error || reserveErrorSpace ? (
            <p
              id={`${field.id}-error`}
              aria-hidden={!field.error ? true : undefined}
              className={`text-xs text-destructive${reserveErrorSpace ? ' min-h-4' : ''}`}
            >
              {field.error}
            </p>
          ) : null}
        </div>
      ))}
    </div>
  );
}

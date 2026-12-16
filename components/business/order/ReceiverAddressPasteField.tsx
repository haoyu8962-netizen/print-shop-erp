'use client';

import { useRef, type ReactNode } from 'react';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { cn } from '@/lib/utils';
import {
  parseReceiverAddressInput,
  pastedTextareaValue,
  receiverAddressChange,
  recognizeReceiver,
  type ReceiverAddressChange,
  type ReceiverRecognition,
} from '@/lib/order/receiver-address-paste';
import { RequiredMark } from '@/components/business/form/RequiredMark';

export const RECEIVER_ADDRESS_PASTE_PLACEHOLDER = '粘贴电商后台地址串，自动拆分';

type Props = {
  /** Textarea id; create forms keep the `-receiver-address-paste` suffix that tests target. */
  id: string;
  /** Set for native `<form action>` submissions. */
  name?: string;
  value: string;
  /** 用 `change.resolve` 更新收货人、电话和省份，键入与粘贴的取舍规则只在一处维护。 */
  onChange: (value: string, change: ReceiverAddressChange) => void;
  label?: ReactNode;
  /** A complete label element, for forms with their own label primitive. */
  labelElement?: ReactNode;
  required?: boolean;
  disabled?: boolean;
  maxLength?: number;
  placeholder?: string;
  invalid?: boolean;
  describedBy?: string;
  /** Parsed 地址 / 平台码 rows under the textarea; on by default. */
  preview?: boolean;
  /** 表单没有单独的省份控件、直接按地址中的省份计费时，在预览中显示识别到的省份。 */
  showProvince?: boolean;
  /** Contact fields shown at the top of the preview box (create forms). */
  children?: ReactNode;
  /** Error message slot rendered right after the textarea. */
  after?: ReactNode;
  className?: string;
  textareaClassName?: string;
};

/**
 * The one delivery-address input. Pasting a whole receiver string splits it
 * into contact facts for the parent; the textarea grows with its content so
 * the full pasted text stays visible.
 */
export function ReceiverAddressPasteField({
  id,
  name,
  value,
  onChange,
  label = '收货地址',
  labelElement,
  required = false,
  disabled = false,
  maxLength,
  placeholder = RECEIVER_ADDRESS_PASTE_PLACEHOLDER,
  invalid,
  describedBy,
  preview = true,
  showProvince = false,
  children,
  after,
  className,
  textareaClassName,
}: Props) {
  const parsed = parseReceiverAddressInput(value);
  const showPreview = preview && value.trim().length > 0;
  // The clipboard text, consumed by the input event the browser fires right
  // after the paste (the native insertion keeps form-level onChange / dirty
  // tracking working). Cleared on the next tick in case nothing was inserted.
  const pasteRef = useRef<string | null>(null);
  // 最近一次识别到的内容；地址文字由外部改写（恢复草稿、切换用途）时按现有文字重新识别。
  const recognitionRef = useRef<ReceiverRecognition | null>(null);
  function report(next: string, pasted: string | null) {
    const before = recognitionRef.current?.text === value
      ? recognitionRef.current
      : recognizeReceiver(value);
    const change = receiverAddressChange(next, pasted, before);
    recognitionRef.current = change.recognition;
    onChange(next, change);
  }
  return (
    <div className={cn('min-w-0', className)}>
      {labelElement ?? (
        <Label htmlFor={id} className="mb-2 block">
          {label}
          {required ? (
            <RequiredMark />
          ) : null}
        </Label>
      )}
      <Textarea
        id={id}
        name={name}
        value={value}
        required={required}
        aria-required={required ? 'true' : undefined}
        aria-invalid={invalid}
        aria-describedby={describedBy}
        disabled={disabled}
        maxLength={maxLength}
        placeholder={placeholder}
        rows={3}
        className={cn('min-h-24 field-sizing-content', textareaClassName)}
        onPaste={(event) => {
          const pasted = event.clipboardData.getData('text');
          const next = pastedTextareaValue(event);
          if (next === value) {
            // Re-pasting the same text changes nothing in the DOM, so no
            // input event follows; still let the parent re-apply the facts.
            report(next, pasted);
            return;
          }
          pasteRef.current = pasted;
          setTimeout(() => {
            pasteRef.current = null;
          }, 0);
        }}
        onChange={(event) => {
          const pasted = pasteRef.current;
          pasteRef.current = null;
          report(event.target.value, pasted);
        }}
      />
      {after}
      {showPreview ? (
        <div className="mt-3 overflow-hidden rounded-xl border">
          {children ? <div className="border-b p-3">{children}</div> : null}
          <div className="grid grid-cols-[4.5rem_minmax(0,1fr)] items-center px-3 py-2.5">
            <span className="text-xs font-bold tracking-widest text-muted-foreground">
              地址
            </span>
            <p className="min-w-0 break-words text-sm font-semibold">
              {parsed.address || '—'}
            </p>
          </div>
          {showProvince ? (
            <div className="grid grid-cols-[4.5rem_minmax(0,1fr)] items-center border-t px-3 py-2.5">
              <span className="text-xs font-bold tracking-widest text-muted-foreground">
                省份
              </span>
              <p className="min-w-0 break-words text-sm font-semibold">
                {parsed.province ?? '未识别，请在地址中写明省市（如广东省佛山市），否则快递费待核价'}
              </p>
            </div>
          ) : null}
          {parsed.platformCode ? (
            <div className="grid grid-cols-[4.5rem_minmax(0,1fr)] items-center border-t px-3 py-2.5">
              <span className="text-xs font-bold tracking-widest text-muted-foreground">
                平台码
              </span>
              <p className="min-w-0 break-words font-mono text-sm font-semibold">
                {parsed.platformCode}
              </p>
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

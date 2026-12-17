'use client';

import { useEffect, useRef } from 'react';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { FormMessage, formMessageA11yProps } from '@/components/ui-business';
import { externalPriceBusinessText } from '@/lib/price/external-price-display';

/**
 * 显示清理后的业务文字；未修改时提交原值，修改后提交输入框当前内容。
 * 提交内容在收集表单数据时决定：隐藏控件的值会随页面刷新变回原值，不能用来保存输入。
 */
export function PreservedBusinessTextField({
  id,
  label,
  hint,
  error,
  rawValue,
  fallback,
  ...inputProps
}: {
  id: string;
  label: string;
  hint?: string;
  error?: string | undefined;
  rawValue: string;
  fallback: string;
  required?: boolean;
  disabled?: boolean;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  const businessValue = externalPriceBusinessText(rawValue);
  const visibleValue = businessValue || (rawValue.trim() ? fallback : '');

  useEffect(() => {
    const input = inputRef.current;
    const form = input?.form;
    if (!input || !form) return;
    const submitVisibleEdit = (event: FormDataEvent) => {
      if (input.value !== input.defaultValue) event.formData.set(id, input.value);
    };
    form.addEventListener('formdata', submitVisibleEdit);
    return () => form.removeEventListener('formdata', submitVisibleEdit);
  }, [id]);

  return (
    <div className="space-y-2">
      <Label htmlFor={id}>{label}</Label>
      <input type="hidden" name={id} defaultValue={rawValue} />
      <Input
        ref={inputRef}
        id={id}
        type="text"
        defaultValue={visibleValue}
        {...(error
          ? formMessageA11yProps(id, 'error')
          : hint
            ? formMessageA11yProps(id, 'hint')
            : {})}
        {...inputProps}
      />
      {error ? (
        <FormMessage fieldId={id} tone="error">
          {error}
        </FormMessage>
      ) : hint ? (
        <FormMessage fieldId={id} tone="hint" className="text-xs">
          {hint}
        </FormMessage>
      ) : null}
    </div>
  );
}

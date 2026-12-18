import { ActionNotice, FormMessage, formMessageA11yProps, formMessageId } from '@/components/ui-business';
import type { BillingProvinceCheck } from '@/lib/order/receiver-address-paste';

/** 省份控件用它关联下方的核对提示。 */
export function billingProvinceA11yProps(fieldId: string, check: BillingProvinceCheck | null) {
  return check ? formMessageA11yProps(fieldId) : {};
}

/** 报价前的省份核对提示：缺省份时说明怎么补，省份与地址不同时用警告样式。 */
export function BillingProvinceMessage({
  fieldId,
  check,
}: {
  fieldId: string;
  check: BillingProvinceCheck | null;
}) {
  if (!check) return null;
  if (check.kind === 'missing') return <FormMessage fieldId={fieldId}>{check.message}</FormMessage>;
  return (
    <div id={formMessageId(fieldId)}>
      <ActionNotice tone="warning" title={check.message} />
    </div>
  );
}

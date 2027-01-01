import type { FieldErrors } from 'react-hook-form';
import type { CreateOrderInput } from '@/lib/auth/schemas';

type ShipmentErrors = FieldErrors<CreateOrderInput>['additionalShipments'];

type ExtraShipmentIssue = {
  /** 出错的输入框。 */
  fieldId: string;
  /** 字段旁的说明。 */
  message: string;
  /** 错误摘要中的说明，写明属于哪个地址。 */
  summary: string;
};

const TEXT_FIELDS = ['receiverName', 'receiverPhone', 'expressCode', 'receiverAddress'] as const;

/** 针对整个列表的校验结果；列表项登记为输入框后，结果位于 root。 */
function listMessage(errors: { message?: string; root?: { message?: string } } | undefined) {
  return errors?.root?.message ?? errors?.message;
}

/** 额外地址的全部校验结果，按页面顺序排列；款式按图号指出。 */
export function extraShipmentIssues(
  errors: ShipmentErrors, shipmentCount: number, items: readonly { fig?: number }[] = [],
): ExtraShipmentIssue[] {
  const overall = listMessage(errors);
  return Array.from({ length: shipmentCount }, (_, index) => {
    const shipment = errors?.[index];
    const path = `additionalShipments.${index}`;
    const issue = (field: string, message: string | undefined, label = '') => message ? [{
      fieldId: `${path}.${field}`, message: `${label}${message}`, summary: `地址 ${index + 2}：${label}${message}`,
    }] : [];
    const quantities = shipment?.itemQuantities;
    return [
      ...TEXT_FIELDS.flatMap((field) => issue(field, shipment?.[field]?.message)),
      ...(Array.isArray(quantities) ? Array.from(quantities) : []).flatMap((error, item) =>
        issue(`itemQuantities.${item}`, error?.message, `款式 #${items[item]?.fig ?? item + 1} 的`)),
      ...issue('itemQuantities.0', listMessage(quantities)),
      ...(index === 0 && overall ? [{ fieldId: `${path}.itemQuantities.0`, message: overall, summary: overall }] : []),
    ];
  }).flat();
}

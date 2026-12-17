import type { PrintShipment } from './print-types';

const CARRIER_LABEL: Record<string, string> = {
  ZTO: '中通',
  SF: '顺丰',
  YTO: '圆通',
  STO: '申通',
  YUNDA: '韵达',
  JD: '京东物流',
  EMS: '邮政 EMS',
  DEPPON: '德邦',
  OTHER: '其他物流',
};

/**
 * 纸面上一个收货地址的物流公司：优先用登记的公司名称，没有名称时用代码对应的名称。
 * 打印模板与生产指令摘要共用，纸面内容变化时摘要随之变化。
 */
export function printShipmentCarrier(
  shipment: Pick<PrintShipment, 'carrierCode' | 'carrierName' | 'carrierRegistered'>,
  isSfCollect: boolean,
): string | null {
  const carrier = shipment.carrierCode?.trim();
  // 到付工单中已按其他物流公司登记的地址，按实际登记打印。
  if (isSfCollect && (!carrier || carrier === 'SF' || !shipment.carrierRegistered)) return '顺丰到付';
  return shipment.carrierName?.trim() || (carrier ? CARRIER_LABEL[carrier] ?? carrier : null);
}

import { ShipmentStatus } from '../../generated/prisma/enums';
import type { Prisma } from '../../generated/prisma/client';

/** 配送方式对应的默认物流公司；管理员登记发货时可以选择实际使用的公司。 */
export function defaultCarrierCode(isSfCollect: boolean): 'SF' | 'ZTO' {
  return isSfCollect ? 'SF' : 'ZTO';
}

/**
 * 切换配送方式后，尚无运单登记的地址改用新的默认物流公司。
 * 管理员登记过且已发货、已有单号或面单的地址保持原记录，只能通过逐地址发货登记更正。
 * 从未登记的地址只有默认值，整单发货的历史地址也跟随配送方式。
 */
export async function applyDefaultCarrierInTx(
  tx: Pick<Prisma.TransactionClient, 'orderShipment'>,
  orderId: string,
  isSfCollect: boolean,
): Promise<void> {
  await tx.orderShipment.updateMany({
    where: {
      orderId,
      OR: [
        { registrationVersion: 0 },
        { status: ShipmentStatus.PLANNED, trackingNo: null, labels: { none: {} } },
      ],
    },
    data: { carrierCode: defaultCarrierCode(isSfCollect), carrierName: null },
  });
}

import { randomUUID } from 'node:crypto';
import { db } from '@/lib/db';
import type { OrderPackagingMode } from '@/generated/prisma/enums';
import { holdFactoryOrder } from '@/lib/order/admin-workflow';
import { calculatePackagingBagCount } from '@/lib/order/packaging-bag-count';
import { registerShipment } from '@/lib/order/shipment-registration';
import { activateProductionOperationsInTx } from '../../operation-materialization-service';
import { reportProductionOperation } from '../../operation-reporting';
import { assignedProduction } from './assigned-production';

type ScanStyle = {
  /** 纯彩印没有烫金颜色；其余为局部烫金，颜色个数就是过版次数。 */
  foilColors: string[];
  quantity: number;
  mode: Extract<OrderPackagingMode, 'SINGLE_STYLE' | 'BOX_TACTILE'>;
  unitsPerPackage: number;
};

/** 隔离库中的旧扫码流程：下发后按岗位认领工序，不派单，师傅当天报工。 */
export function scanProduction(name: string) {
  const base = assignedProduction(name);

  async function releasedScanOrder(styles: ScanStyle[]) {
    const craft = await db.craft.findUniqueOrThrow({ where: { code: 'FLAT_FOIL_PARTIAL' } });
    const order = await db.order.create({ data: { orderNo: `${name}-${randomUUID()}`, customName: '扫码生产验收', submitterId: base.sales.id, createdById: base.admin.id, submitterRole: 'SALES', settlementType: 'EXTERNAL_SALES',
      status: 'CONFIRMED', pricingStatus: 'ADMIN_CONFIRMED', pricingConfirmedAt: new Date(), pricingConfirmedById: base.admin.id, confirmedFee: '100', totalAmount: '100',
      items: { create: styles.map((style, index) => ({ name: `扫码款${index + 1}`, sequence: index + 1, fig: index + 1, quantity: style.quantity, productStructure: 'STANDARD_ENVELOPE' as const, paperType: '珠光纸', frontFoilColors: style.foilColors,
        ...(style.foilColors.length ? { craft: 'PARTIAL' as const, pricingRoute: 'CUSTOM_SINGLE_FLAT_FOIL' as const, foilTechnique: 'FLAT' as const, crafts: [craft.id] }
          : { craft: 'PRINT' as const, pricingRoute: 'COLOR_PRINT' as const, foilTechnique: 'NONE' as const, crafts: [] }) })) } }, include: { items: { orderBy: { sequence: 'asc' } } } });
    for (const [index, item] of order.items.entries()) {
      const { mode, unitsPerPackage } = styles[index];
      const count = calculatePackagingBagCount({ mode, itemQuantities: [item.quantity], itemUnitsPerBag: [unitsPerPackage] });
      if (!count.complete) throw new Error(count.errors.join('；'));
      await db.orderPackagingGroup.create({ data: { orderId: order.id, sequence: item.sequence, mode, actualBagCount: count.bagCount, lines: { create: { orderItemId: item.id, unitsPerBag: unitsPerPackage } } } });
    }
    // 盒数按每个收货地址分别进位，下发前要有完整的地址明细。
    if (styles.some(style => style.mode !== 'SINGLE_STYLE')) await db.orderShipment.create({ data: { orderId: order.id, sequence: 1, receiverName: '验收', receiverPhone: '13800138000', receiverAddress: '验收地址',
      lines: { create: order.items.map(item => ({ orderItemId: item.id, quantity: item.quantity })) } } });
    return { orderId: order.id, orderNo: order.orderNo, operations: await release(order.id) };
  }

  /** 按旧扫码流程下发已确认的工单，返回生成的工序。 */
  async function release(orderId: string) {
    await db.$transaction(tx => activateProductionOperationsInTx(tx, orderId, base.admin, undefined, { targetStatus: 'RELEASED' }));
    return currentOperations(orderId);
  }

  /** 当前版本的烫金与包装工序，包装按款式次序排列。 */
  async function currentOperations(orderId: string) {
    const { workOrderVersion } = await db.order.findUniqueOrThrow({ where: { id: orderId } });
    const rows = await db.productionOperation.findMany({ where: { orderId, workOrderVersion }, include: { sources: { include: { packagingGroup: true } } }, orderBy: { createdAt: 'asc' } });
    return {
      foiling: rows.filter(row => row.operationType !== 'PACKING'),
      packing: rows.filter(row => row.operationType === 'PACKING').sort((left, right) => left.sources[0].packagingGroup!.sequence - right.sources[0].packagingGroup!.sequence),
    };
  }

  /** completed 为计件数量（烫金个数、袋数或盒数），pieces 为工单件数进度。 */
  async function report(operationId: string, worker: { id: string; role: 'WORKER' }, completed: number, pieces: number) {
    return reportProductionOperation({ operationId, completedQty: completed, defectQty: 0, reworkQty: 0, workOrderProgressQuantity: pieces, idempotencyKey: randomUUID() }, worker);
  }

  async function hold(orderId: string) {
    return holdFactoryOrder({ orderId, reasonCode: 'DESIGN_ERROR', reasonNote: '图稿有误，先停止生产', affectedFigs: [1], idempotencyKey: randomUUID() }, base.admin);
  }

  /** 全部报工后发货并结算。收费工单发货还要先核定物流费用，这里改为免费重做。 */
  async function shipAndSettle(orderId: string) {
    const source = await db.order.create({ data: { orderNo: `${name}-source-${randomUUID()}`, submitterId: base.sales.id, createdById: base.admin.id, submitterRole: 'SALES', settlementType: 'EXTERNAL_SALES', status: 'SHIPPED', shippedAt: new Date() } });
    await db.$transaction(async tx => {
      await tx.order.update({ where: { id: orderId }, data: { kind: 'REWORK', sourceOrderId: source.id, settlementType: 'NO_CHARGE', billingMode: 'NO_CHARGE', pricingStatus: 'AUTO_CONFIRMED', pricingConfirmedById: null, confirmedFee: '0', totalAmount: '0' } });
      for (const item of await tx.orderItem.findMany({ where: { orderId } })) {
        await tx.orderItem.update({ where: { id: item.id }, data: { pricingSnapshot: { source: 'FREE_REWORK', version: 1, sourceOrderId: source.id, sourceOrderItemId: item.id } } });
      }
    });
    const shipment = await db.orderShipment.create({ data: { orderId, sequence: 1, receiverName: '验收', receiverPhone: '13800138000', receiverAddress: '验收地址' } });
    const order = await db.order.findUniqueOrThrow({ where: { id: orderId } });
    await registerShipment({ orderId, shipmentId: shipment.id, expectedVersion: shipment.registrationVersion, expectedRevision: order.revision, expectedEditVersion: order.editVersion,
      expectedWorkOrderVersion: order.workOrderVersion, expectedPriceRevision: order.priceRevision, idempotencyKey: randomUUID(), trackingNo: `ZT${Date.now()}`, carrierCode: 'ZTO', carrierName: '', confirm: true }, base.admin);
    return (await db.order.findUniqueOrThrow({ where: { id: orderId } })).status;
  }

  return { ...base, releasedScanOrder, release, currentOperations, report, hold, shipAndSettle };
}

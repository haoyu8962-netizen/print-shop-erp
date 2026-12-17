import type { Prisma } from '../../generated/prisma/client';
import type { parseSalesHistoryPreview } from './sales-history-preview';

type SalesHistoryRow = ReturnType<typeof parseSalesHistoryPreview>[number];

function reviewNote(row: SalesHistoryRow) {
  const original = row.amount === null ? '原总费用未填' : `原总费用 ${row.amount}，分项差额 ${row.difference}`;
  return `${original}。原分项依次为 ${row.parts.map((part) => part ?? '未填').join('、')}，合计 ${row.componentTotal}；工单金额暂按分项合计，待核对。`;
}

/**
 * 只用于隔离库的历史回放：分项与总费用一致的记录写成已结算，其余保持待核对草稿。
 * 草稿金额取分项合计，与收费明细一致且不低于加工费；原总费用只记在备注里。
 */
export async function appendSalesHistoryOrders(tx: Prisma.TransactionClient, input: {
  rows: SalesHistoryRow[]; digest: string; submitterId: string; adminId: string;
}) {
  const { rows, digest, submitterId, adminId } = input;
  const crafts = await tx.craft.findMany({ select: { id: true, name: true } });
  for (const row of rows) {
    const id = `history-${digest}-${row.id}`;
    const at = new Date(`${row.date}T12:00:00+08:00`);
    const confirmed = row.balanced;
    const craft = crafts.find((entry) => entry.name === row.process);
    const charges = [
      { categoryId: 'ccc_packing_material', description: '纸箱', amount: row.parts[3] },
      { categoryId: 'ccc_shipping_fee', description: '快递', amount: row.parts[4] },
      { categoryId: 'ccc_plate_making_fee', description: '版费', amount: row.parts[5] },
    ].filter((charge) => charge.amount !== null);
    await tx.order.create({ data: {
      id, orderNo: `HIST-${digest.slice(0, 4)}-${row.id}`, submitterId, submitterRole: 'SALES', createdById: adminId,
      settlementType: 'EXTERNAL_SALES', billingMode: 'CHARGE', status: confirmed ? 'SETTLED' : 'DRAFT',
      customName: row.name, customerRef: `历史回放测试 ${row.id}`, packageRequirement: row.pack,
      remark: `历史回放测试；来源：${row.file} ${row.sheet} 第 ${row.row} 行。原日期 ${row.date}。测试发货、结算日期借用原日期，不代表实际履约。原款数：${row.styles ?? '未填'}。原数量：${row.quantityRaw ?? '未填'}，总数：${row.g ?? '未填'}，总计：${row.h ?? '未填'}。${row.conflictingTotals ? '原总数量不一致，待核对。' : ''}${row.balanced ? '' : reviewNote(row)}`,
      processingAmount: row.processing, packagingAmount: row.parts[2] ?? '0', totalAmount: row.componentTotal,
      confirmedFee: confirmed ? row.amount : null, settledFee: confirmed ? row.amount : null,
      settledAt: confirmed ? at : null, shippedAt: confirmed ? at : null, completedAt: confirmed ? at : null,
      settlementContractVersion: confirmed ? 2 : null,
      pricingStatus: confirmed ? 'ADMIN_CONFIRMED' : 'PENDING_ADMIN_CONFIRMATION',
      pricingConfirmedAt: confirmed ? at : null, pricingConfirmedById: confirmed ? adminId : null,
      createdAt: at, updatedAt: at,
      items: row.quantity ? { create: [{ id: `${id}-item`, sequence: 1, name: row.name ?? '历史工单', quantity: row.quantity,
        paperType: row.paper, specification: row.size, crafts: craft ? [craft.id] : [], pricingRoute: 'MANUAL_QUOTE',
        productStructure: 'UNSPECIFIED', foilTechnique: 'UNSPECIFIED', subtotal: row.processing,
        remark: `原表款数 ${row.styles ?? '未填'}；测试按整行展示，未推断分款数量`,
      }] } : undefined,
      customerCharges: { create: charges.map((charge, index) => ({ ...charge, businessKey: `HISTORY:${index}`,
        status: confirmed ? 'FINAL' : 'ESTIMATED', createdById: adminId,
        finalizedById: confirmed ? adminId : null, finalizedAt: confirmed ? at : null,
      })) },
    } });
  }
}

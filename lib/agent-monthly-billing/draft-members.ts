import { promisify } from 'node:util';
import { deflateRaw, inflateRaw } from 'node:zlib';
import type { Prisma } from '@/generated/prisma/client';
import { AgentMonthlyBillingError } from './errors';
import type { createBillSettlementDetail } from './settlement-detail';

type Tx = Prisma.TransactionClient;

// 每次限制工单键及写入参数数量，收费明细也只随所在批次读取。
export const MEMBER_BATCH_SIZE = 1_000;
// Prisma 会在进程中保留近期查询参数。写入使用更小的批次，限制结算 JSON 的常驻内存。
const WRITE_BATCH_SIZE = 125;

export type DraftMember = {
  orderId: string;
  orderNoSnapshot: string;
  workOrderVersionSnapshot: number;
  orderStatusSnapshot: string;
  customerRefSnapshot: string | null;
  settledFeeSnapshot: string;
  settlementDetailSnapshot: NonNullable<ReturnType<typeof createBillSettlementDetail>>;
  settledAtSnapshot: Date;
};

const compress = promisify(deflateRaw);
const decompress = promisify(inflateRaw);

// 写入前必须核对整张账单。每批只保留归属核对用的字段和可直接写入的 JSON。
export async function prepareDraftBatch(members: DraftMember[]) {
  const parts: (string | Promise<Buffer>)[] = [];
  for (let start = 0; start < members.length; start += WRITE_BATCH_SIZE) {
    const slice = members.slice(start, start + WRITE_BATCH_SIZE);
    const json = JSON.stringify(slice);
    parts.push(slice.length === WRITE_BATCH_SIZE ? compress(json, { level: 1 }) : json);
  }
  return {
    orders: members.map(({ orderId, orderNoSnapshot }) => ({ orderId, orderNoSnapshot })),
    payloads: await Promise.all(parts),
  };
}

export type DraftBatch = Awaited<ReturnType<typeof prepareDraftBatch>>;

export async function readBillOrderIds(tx: Tx, billId: string) {
  const ids: string[] = [];
  for (;;) {
    const last = ids.at(-1);
    const batch = await tx.agentMonthlyBillItem.findMany({
      where: { billId, ...(last ? { orderId: { gt: last } } : {}) },
      select: { orderId: true }, orderBy: { orderId: 'asc' }, take: MEMBER_BATCH_SIZE,
    });
    for (const item of batch) ids.push(item.orderId);
    if (batch.length < MEMBER_BATCH_SIZE) return ids;
  }
}

async function writeBatch(tx: Tx, billId: string, payload: Buffer | string) {
  const json = typeof payload === 'string' ? payload : (await decompress(payload)).toString('utf8');
  // 用同一组字段比较和更新，原明细 ID、创建时间及内容未变的记录保持原状。
  await tx.$executeRaw`
    MERGE INTO "AgentMonthlyBillItem" AS m
    USING jsonb_populate_recordset(NULL::"AgentMonthlyBillItem", ${json}::jsonb) AS s
    ON m."billId" = ${billId} AND m."orderId" = s."orderId"
    WHEN MATCHED AND
      (m."orderNoSnapshot", m."workOrderVersionSnapshot", m."orderStatusSnapshot",
       m."customerRefSnapshot", m."settledFeeSnapshot", m."settlementDetailSnapshot", m."settledAtSnapshot")
      IS DISTINCT FROM
      (s."orderNoSnapshot", s."workOrderVersionSnapshot", s."orderStatusSnapshot",
       s."customerRefSnapshot", s."settledFeeSnapshot", s."settlementDetailSnapshot", s."settledAtSnapshot")
    THEN UPDATE SET
        "orderNoSnapshot" = s."orderNoSnapshot",
        "workOrderVersionSnapshot" = s."workOrderVersionSnapshot",
        "orderStatusSnapshot" = s."orderStatusSnapshot",
        "customerRefSnapshot" = s."customerRefSnapshot",
        "settledFeeSnapshot" = s."settledFeeSnapshot",
        "settlementDetailSnapshot" = s."settlementDetailSnapshot",
        "settledAtSnapshot" = s."settledAtSnapshot",
        "updatedAt" = CURRENT_TIMESTAMP
    WHEN NOT MATCHED THEN INSERT (
      "id", "billId", "orderId", "orderNoSnapshot", "workOrderVersionSnapshot", "orderStatusSnapshot",
      "customerRefSnapshot", "settledFeeSnapshot", "settlementDetailSnapshot", "settledAtSnapshot", "updatedAt"
    ) VALUES (
      gen_random_uuid()::text, ${billId}, s."orderId", s."orderNoSnapshot", s."workOrderVersionSnapshot",
      s."orderStatusSnapshot", s."customerRefSnapshot", s."settledFeeSnapshot", s."settlementDetailSnapshot",
      s."settledAtSnapshot", CURRENT_TIMESTAMP
    )
  `;
}

/** 调用方已锁定草稿账单。先核对全部归属，再增删改，任一批失败均由外层事务回滚。 */
export async function replaceDraftMembers(tx: Tx, billId: string, batches: DraftBatch[]) {
  const unmatched = new Set(await readBillOrderIds(tx, billId));
  for (const { orders } of batches) {
    const ids: string[] = [];
    for (const { orderId } of orders) {
      if (!unmatched.delete(orderId)) ids.push(orderId);
    }
    if (!ids.length) continue;
    const foreign = await tx.agentMonthlyBillItem.findFirst({
      where: { orderId: { in: ids }, billId: { not: billId } }, select: { orderId: true },
    });
    if (foreign) {
      const orderNo = orders.find(row => row.orderId === foreign.orderId)?.orderNoSnapshot;
      throw new AgentMonthlyBillingError(`工单 ${orderNo ?? '资料缺失'} 已列入其他账单，请核对该工单的账单归属`);
    }
  }

  const stale = Array.from(unmatched);
  for (let start = 0; start < stale.length; start += MEMBER_BATCH_SIZE) {
    await tx.agentMonthlyBillItem.deleteMany({
      where: { billId, orderId: { in: stale.slice(start, start + MEMBER_BATCH_SIZE) } },
    });
  }
  for (const { payloads } of batches) {
    for (const payload of payloads) await writeBatch(tx, billId, payload);
  }
}

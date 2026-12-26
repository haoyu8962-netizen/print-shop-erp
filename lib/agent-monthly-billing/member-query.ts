import type { Prisma } from '@/generated/prisma/client';
import { firstSearchParam, paginatedResult, paginationWindow, parsePositiveInt } from '@/lib/admin/table';
import { BILL_ITEM_PAGE_SIZE, filterBillItems } from './item-list';
import { MEMBER_BATCH_SIZE } from './draft-members';

export type MemberRequest =
  | { kind: 'page'; q?: string | string[]; page?: string | string[] }
  | { kind: 'item'; itemId: string }
  | { kind: 'export'; q: string; assertLimit: (count: number) => void };
type Batch = {
  where: Prisma.AgentMonthlyBillItemWhereInput;
  orderBy: Prisma.AgentMonthlyBillItemOrderByWithRelationInput[];
  cursor?: { id: string };
  skip?: number;
  take: number;
};

function memberOrder(): Batch['orderBy'] {
  return [{ settledAtSnapshot: 'asc' }, { id: 'asc' }];
}

export function firstMembers(request?: MemberRequest) {
  if (request?.kind === 'item') return { where: { id: request.itemId }, take: 1 };
  return { orderBy: memberOrder(), take: request?.kind === 'page' ? BILL_ITEM_PAGE_SIZE : MEMBER_BATCH_SIZE };
}

export async function* billMemberBatches<T extends { id: string }>(
  where: Batch['where'], read: (batch: Batch) => Promise<T[]>, after?: string,
) {
  for (;;) {
    const rows = await read({
      where, orderBy: memberOrder(), take: MEMBER_BATCH_SIZE,
      ...(after ? { cursor: { id: after }, skip: 1 } : {}),
    });
    if (!rows.length) return;
    yield rows;
    if (rows.length < MEMBER_BATCH_SIZE) return;
    after = rows[rows.length - 1].id;
  }
}

// 旧快照可能缺少名称或金额不一致。沿用列表的名称判定，在每一批内筛选，只保留匹配的编号。
async function matchingIds(tx: Prisma.TransactionClient, where: Batch['where'], q: string) {
  const ids: string[] = [];
  const read = (batch: Batch) => tx.agentMonthlyBillItem.findMany({
    ...batch, select: {
      id: true, orderNoSnapshot: true, settlementDetailSnapshot: true, settledFeeSnapshot: true,
      order: { select: { customName: true } },
    },
  });
  for await (const rows of billMemberBatches(where, read)) {
    for (const item of filterBillItems(rows, q)) ids.push(item.id);
  }
  return ids;
}

/** 调用方先按账单权限读取首批。只有明细超过首批时，才需要分页或继续读取。 */
export async function completeBillMembers<T extends { id: string }>(
  tx: Prisma.TransactionClient,
  where: Batch['where'],
  first: T[],
  count: number,
  request: MemberRequest | undefined,
  read: (batch: Batch) => Promise<T[]>,
) {
  if (request?.kind === 'item' || first.length === count) return { items: first };
  const q = firstSearchParam(request?.q).trim().slice(0, 100);
  const ids = q ? await matchingIds(tx, where, q) : undefined;
  const total = ids?.length ?? count;
  if (request?.kind === 'page') {
    const window = paginationWindow(total, parsePositiveInt(request.page, { defaultValue: 1 }), BILL_ITEM_PAGE_SIZE);
    const selected = ids?.slice(window.skip, window.skip + window.take);
    const items = !selected && window.page === 1 ? first : await read({
      where: selected ? { ...where, id: { in: selected } } : where,
      orderBy: memberOrder(), skip: selected ? 0 : window.skip, take: window.take,
    });
    return { items, memberPage: { ...paginatedResult(items, total, window), q, itemCount: count } };
  }
  request?.assertLimit(total);
  const items = ids ? [] as T[] : first;
  if (ids) {
    for (let start = 0; start < ids.length; start += MEMBER_BATCH_SIZE) {
      const batch = await read({
        where: { ...where, id: { in: ids.slice(start, start + MEMBER_BATCH_SIZE) } },
        orderBy: memberOrder(), take: MEMBER_BATCH_SIZE,
      });
      for (const item of batch) items.push(item);
    }
  } else {
    for await (const batch of billMemberBatches(where, read, first.at(-1)?.id)) {
      for (const item of batch) items.push(item);
    }
  }
  if (items.length !== total) throw new Error('账单明细数量与汇总不一致');
  return { items };
}

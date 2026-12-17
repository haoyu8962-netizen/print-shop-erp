import { paginatedResult, paginationWindow, parsePositiveInt } from '@/lib/admin/table';
import { Prisma } from '@/generated/prisma/client';
import type { Role } from '@/generated/prisma/enums';
import { db } from '@/lib/db';
import { assertWorkerPortalActor } from '@/lib/production/worker-report-portal';

const CORRECTED = ['correction', 'notActuallyProduced'];

/**
 * 与 isCorrectedWage 相同的判断。没有更正标记的提成取值为空，只写“不等于 true”会连同正常提成一起排除，
 * 所以两种情况都要列出。
 */
const ACTUALLY_PRODUCED: Prisma.ProductionWageWhereInput = {
  OR: [{ snapshot: { path: CORRECTED, equals: Prisma.AnyNull } }, { snapshot: { path: CORRECTED, not: true } }],
};

/** 师傅本人尚未结算的完工提成。已更正为没有实际生产的登记不列出，实际生产的零元提成照常列出。 */
export async function listWorkerPendingWages(actor: { id: string; role: Role }, input: { from?: Date; to?: Date; page?: string | string[] }) {
  await assertWorkerPortalActor(actor);
  const where: Prisma.ProductionWageWhereInput = { ...ACTUALLY_PRODUCED, workerId: actor.id, settlementId: null,
    ...(input.from || input.to ? { workDate: { ...(input.from ? { gte: input.from } : {}), ...(input.to ? { lte: input.to } : {}) } } : {}) };
  const total = await db.productionWage.count({ where });
  const window = paginationWindow(total, parsePositiveInt(input.page, { defaultValue: 1 }), 20);
  const rows = await db.productionWage.findMany({ where, orderBy: [{ workDate: 'desc' }, { id: 'asc' }], skip: window.skip, take: window.take,
    include: { job: { select: { label: true, orderId: true, order: { select: { orderNo: true, customName: true } } } } } });
  return paginatedResult(rows, total, window);
}

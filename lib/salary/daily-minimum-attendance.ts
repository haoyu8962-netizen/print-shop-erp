import type { Prisma } from '@/generated/prisma/client';
import { DAILY_MINIMUM, PLANNED_LEAVE_EXCLUSION } from './daily-minimum';

/** Use the immutable attendance identity, including workers who later changed roles. */
export async function dailyMinimumAttendance(tx: Pick<Prisma.TransactionClient, 'attendance'>, workDate: string, workerId?: string) {
  if (workDate < DAILY_MINIMUM.effectiveFrom) return [];
  return tx.attendance.findMany({
    where: { date: new Date(`${workDate}T00:00:00Z`), roleSnapshot: 'WORKER', workerTypeSnapshot: { not: null },
      identitySnapshotVerified: true, workUnits: { gt: 0 }, ...(workerId ? { workerId } : {}) },
    select: { id: true, workerId: true, workUnits: true, roleSnapshot: true, workerTypeSnapshot: true,
      worker: { select: { displayName: true, username: true } } },
  });
}

/** 全天请假事实（请假 1 天且无出勤）；规则 2 生效日前不查。 */
export async function dailyMinimumFullDayLeave(tx: Pick<Prisma.TransactionClient, 'attendance'>, workDate: string, workerId?: string) {
  if (workDate < PLANNED_LEAVE_EXCLUSION.effectiveFrom) return [];
  return tx.attendance.findMany({
    where: { date: new Date(`${workDate}T00:00:00Z`), leaveUnits: { gte: 1 }, workUnits: 0, ...(workerId ? { workerId } : {}) },
    select: { id: true, workerId: true, leaveUnits: true, leaveType: true },
  });
}

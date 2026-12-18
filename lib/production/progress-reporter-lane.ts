import type { Prisma } from '../../generated/prisma/client';
import { WorkerType } from '../../generated/prisma/enums';
import type { OperationReporterAccount } from './reporter-operation-lane';

/**
 * Progress follows the craft's configured job/machine lane, not personal assignments.
 * 进度步骤和派工目标只为生成版本时的厂内工艺存在，这里不再按字典的外协标记过滤，
 * 否则投产后修改标记会让已下发的步骤无人可报。
 */
export async function progressCraftIdsForReporter(
  client: Pick<Prisma.TransactionClient, 'craft'>,
  account: OperationReporterAccount,
): Promise<string[]> {
  if (account.role !== 'WORKER' || !account.isActive || !account.workerType) return [];
  if (account.workerType === WorkerType.MACHINE && !account.machineType) return [];
  const rows = await client.craft.findMany({
    where: {
      isActive: true,
      defaultWorkerType: account.workerType,
      ...(account.workerType === WorkerType.MACHINE ? {
        OR: [
          { inHouseMachineTypes: { has: account.machineType! } },
          { inHouseMachineTypes: { isEmpty: true }, defaultMachineType: account.machineType },
        ],
      } : {}),
    },
    select: { id: true },
  });
  return rows.map(row => row.id);
}

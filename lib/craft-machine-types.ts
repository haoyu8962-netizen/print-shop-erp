import { MachineType, WorkerType } from '../generated/prisma/enums';
import { PIECEWORK_CRAFT_CODE_WHITELIST } from './production/progress-materializer';

export const CRAFT_MACHINE_TYPES = [
  MachineType.HAND_PRESS,
  MachineType.WINDMILL,
  MachineType.GLUE,
] as const;

type CraftMachineConfig = {
  defaultWorkerType: WorkerType | null;
  defaultMachineType: MachineType | null;
  inHouseMachineTypes: readonly MachineType[];
};

/** 可以承接该工艺的主机型，口径与 progressCraftIdsForReporter 一致。 */
export function craftMachineTypes(craft: CraftMachineConfig): MachineType[] {
  if (craft.defaultWorkerType !== WorkerType.MACHINE) return [];
  if (craft.inHouseMachineTypes.length > 0) return [...craft.inHouseMachineTypes];
  return craft.defaultMachineType ? [craft.defaultMachineType] : [];
}

/** 局部烫金、专版烫金和打包按固定岗位分配，其他厂内工艺按工艺设置的机型分配。 */
export function usesCraftMachineTypes(craft: { code: string }): boolean {
  return !PIECEWORK_CRAFT_CODE_WHITELIST.has(craft.code);
}

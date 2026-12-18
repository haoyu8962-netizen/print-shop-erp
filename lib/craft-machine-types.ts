import { MachineType, WorkerType } from '../generated/prisma/enums';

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

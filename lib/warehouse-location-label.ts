import type { WarehouseLocationOption } from '@/lib/warehouse';

type LabelledLocation = Pick<
  WarehouseLocationOption,
  'warehouseCode' | 'warehouseName' | 'code' | 'name'
> & { isDefault?: boolean };

/** 同一仓库允许重名库位，选择、核对和记录都要带编码才能区分。 */
export function warehouseLocationLabel(location: LabelledLocation): string {
  return `${location.warehouseCode} · ${location.warehouseName} / ${location.code} · ${location.name}${location.isDefault ? '（默认）' : ''}`;
}

/** 核对弹窗中的库位；留空表示使用默认库位。 */
export function selectedLocationLabel(
  locationId: string,
  options: readonly WarehouseLocationOption[],
): string {
  const location = locationId
    ? options.find((option) => option.id === locationId)
    : options.find((option) => option.isDefault);
  if (!location) return locationId ? `库位 ${locationId}` : '系统默认库位';
  return warehouseLocationLabel(location);
}

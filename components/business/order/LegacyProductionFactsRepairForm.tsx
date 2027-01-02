'use client';

import { OrderCraft, OrderPackagingMode } from '@/generated/prisma/enums';
import { repairLegacyProductionFactsAction } from '@/actions/order-production-facts';
import { adminOrderCraftTags } from '@/lib/order/admin-list-presentation';
import { orderItemFigure } from '@/lib/order/item-figure';
import { PACKAGING_MODE_LABELS } from '@/lib/order/packaging-mode';
import { isValidPackagingUnitsPerBag } from '@/lib/order/packaging-units';
import { ActionNotice, PendingButton, useRecoverableActionState, toStatusError, reloginLink } from '@/components/ui-business';
import { Input } from '@/components/ui/input';
import { NativeSelect } from '@/components/ui/native-select';
import type { getLegacyProductionFactsRepair } from '@/lib/order/legacy-production-facts-presentation';
import { ProductionReadinessWarning } from './ProductionReadinessWarning';
import { useOrderOperationResult } from './OrderOperationResult';

type Props = { canRepair: boolean; facts: NonNullable<Awaited<ReturnType<typeof getLegacyProductionFactsRepair>>> };
export function LegacyProductionFactsRepairForm({ facts, canRepair }: Props) {
  const operationResult = useOrderOperationResult();
  const [state, action, pending] = useRecoverableActionState<Awaited<ReturnType<typeof repairLegacyProductionFactsAction>>, FormData>(async (previous, formData) => {
    operationResult?.clear();
    const next = await repairLegacyProductionFactsAction(previous, formData);
    // 保存后表单随新版本重建，资料补齐时整块移除，结果交给外层保留。
    if (next?.status === 'success') operationResult?.report({ title: '生产资料已保存',
      description: next.result.ready ? undefined : <ProductionReadinessWarning readiness={next.result} title="工单仍需补齐以下资料：" /> });
    return next;
  }, toStatusError);
  if (!canRepair) return null;
  if (facts.hasPendingRequest) return <ActionNotice tone="warning" title="暂不能补录生产资料"
    description="工单有待审核申请，补录后原申请不能再批准。请先批准或拒绝申请，再补录。" />;
  const errors = state?.status === 'invalid' ? state.fieldErrors : {};
  const fieldError = (path: string) => errors[path]?.length ? <p id={`${facts.orderId}-${path}-error`} className="text-sm text-destructive">{errors[path].join('；')}</p> : null;
  // 提交被拒绝时保留已选工艺、每包数量和包装方式；保存成功后工单版本变化，表单随新版本重新挂载。
  return <form action={action} onReset={(event) => event.preventDefault()} className="space-y-4">
    <h2 className="text-base font-semibold">补录生产资料</h2>
    <input type="hidden" name="orderId" value={facts.orderId} />
    <input type="hidden" name="expectedOrderRevision" value={facts.expectedOrderRevision} />
    <fieldset disabled={pending} className="space-y-4">
      {facts.items.map((item, index) => <div key={item.id} className="space-y-2">
        <p className="text-sm font-medium">款式 #{orderItemFigure(item)} {item.name}</p>
        <input type="hidden" name={`items.${index}.itemId`} value={item.id} />
        {item.craft === null ? <label className="block space-y-1 text-sm">工艺
          <NativeSelect className="w-full" name={`items.${index}.craft`} required defaultValue="" aria-invalid={!!errors[`items.${index}.craft`]} aria-describedby={errors[`items.${index}.craft`]?.length ? `${facts.orderId}-items.${index}.craft-error` : undefined}>
            <option value="" disabled>请选择工艺</option>
            {Object.values(OrderCraft).map((craft) => <option key={craft} value={craft}>{adminOrderCraftTags([craft])[0]}</option>)}
          </NativeSelect>{fieldError(`items.${index}.craft`)}
        </label> : null}
        {facts.needsPackaging ? <label className="block space-y-1 text-sm">每包数量
          <Input name={isValidPackagingUnitsPerBag(item.pack) ? undefined : `items.${index}.unitsPerBag`} type="number" min={1} max={9999999} step={1} required readOnly={isValidPackagingUnitsPerBag(item.pack)} defaultValue={item.pack ?? ''} aria-invalid={!!errors[`items.${index}.unitsPerBag`]} aria-describedby={errors[`items.${index}.unitsPerBag`]?.length ? `${facts.orderId}-items.${index}.unitsPerBag-error` : undefined} />
          {fieldError(`items.${index}.unitsPerBag`)}
        </label> : null}
      </div>)}
      {facts.needsPackaging ? <label className="block space-y-1 text-sm">包装方式
        <NativeSelect className="w-full" name="packagingMode" defaultValue={facts.packagingMode ?? ''} required aria-invalid={!!errors.packagingMode}>
          <option value="" disabled>请选择包装方式</option>
          {Object.values(OrderPackagingMode).map((mode) => <option key={mode} value={mode}>{PACKAGING_MODE_LABELS[mode]}</option>)}
        </NativeSelect>{fieldError('packagingMode')}
      </label> : null}
      <PendingButton pending={pending} pendingLabel="正在保存…">保存生产资料</PendingButton>
    </fieldset>
    {state?.status === 'error' ? <p role="alert" className="text-sm text-destructive">{state.message}{reloginLink(state.message)}</p> : null}
    {state?.status === 'invalid' ? <p role="alert" className="text-sm text-destructive">{Object.values(errors).flat().join('；')}</p> : null}
    {state?.status === 'success' && !operationResult ? <><p role="status" className="text-sm">生产资料已保存</p><ProductionReadinessWarning readiness={state.result} title="工单仍需补齐以下资料：" /></> : null}
  </form>;
}

'use client';

import { useActionState } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { closeProductionWageSupplementAction } from '@/actions/production-dispatch';

/** 业主 2026-12-04 规则 4：线下补付后据证关闭协作提成待补发。 */
export function WageSupplementCloseForm({ supplementId, revision }: { supplementId: string; revision: number }) {
  const [state, action, pending] = useActionState(closeProductionWageSupplementAction, null);
  const id = `${supplementId}-close-reason`;
  return <form action={action} aria-busy={pending} className="space-y-3 rounded-lg border p-3">
    <input type="hidden" name="supplementId" value={supplementId} /><input type="hidden" name="revision" value={revision} />
    <p className="text-sm">仅在已线下补付、或有证据证明无需补发时关闭；补发记录和原结算继续保留。</p>
    <label className="block space-y-1" htmlFor={id}><span>核对依据</span><Input id={id} name="reason" maxLength={500} required className="min-h-11" /></label>
    <Button type="submit" variant="outline" className="min-h-11" disabled={pending || state?.ok}>{pending ? '正在保存…' : '据证关闭待补工资'}</Button>
    {state && <p role="status" className={state.ok ? 'text-muted-foreground' : 'text-destructive'}>{state.message}</p>}
  </form>;
}

'use client';
import { useState } from 'react';
import { editSalesTextAction } from '@/actions/order-sales-text';
import { Button } from '@/components/ui/button';
import { Textarea } from '@/components/ui/textarea';
import { Input } from '@/components/ui/input';
import { ActionNotice, useRecoverableActionState, reloginLink } from '@/components/ui-business';
type SalesTextResult = Awaited<ReturnType<typeof editSalesTextAction>>;
const toSalesTextError = (error: string): SalesTextResult => ({ error });

export function SalesTextEditForm({ orderId, targetId, field, version, value, label }: {
  orderId: string; targetId: string; field: 'itemName' | 'itemRemark' | 'packagingName'; version: number; value: string; label: string;
}) {
  const [draft, setDraft] = useState(value);
  const [state, action, pending] = useRecoverableActionState<SalesTextResult, FormData>(editSalesTextAction.bind(null, orderId, targetId, field), toSalesTextError);
  const [receivedState, setReceivedState] = useState(state);
  if (state !== receivedState) {
    setReceivedState(state);
    // 只多了首尾空格等没有变化的结果不会更换表单，输入框恢复为已保存的内容；保存失败时保留填写内容。
    if (state?.saved && !state.changed) setDraft(value);
  }
  const busy = pending || Boolean(state?.changed);
  return <form action={action} onReset={(event) => event.preventDefault()} aria-label={label} aria-busy={busy} className="mt-3 space-y-2">
    <input type="hidden" name="expectedEditVersion" value={version} />
    <label className="block space-y-1 text-sm"><span>{label}</span>{field === 'itemRemark' ? <Textarea name="value" value={draft} onChange={(event) => setDraft(event.target.value)} maxLength={1000} disabled={busy} /> : <Input name="value" value={draft} onChange={(event) => setDraft(event.target.value)} required={field === 'itemName'} maxLength={64} disabled={busy} />}</label>
    {state?.error ? <p role="alert" className="text-sm text-destructive">{state.error}{reloginLink(state.error)}</p> : null}
    {/* 有改动时父级按 editVersion 重挂载本表单、页面文字随之更新；只有「没变化」
        这一种结果不会引起任何可见变化，所以必须在这里明确说出来。 */}
    {state?.saved ? <ActionNotice tone={state.changed ? 'success' : 'info'} title={state.changed ? `${label}已保存` : `${label}没有变化，未保存`} /> : null}
    <Button type="submit" size="sm" disabled={busy}>{pending ? '正在保存…' : `保存${label}`}</Button>
  </form>;
}

'use client';

import Decimal from 'decimal.js';
import { formatMoney, formatMoneyDelta } from '@/lib/dashboard/format';
import { useState } from 'react';
import { Button } from '@/components/ui/button';
import { reloginLink, toNotOk, useRecoverableActionState } from '@/components/ui-business';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { allocateProductionWagesAction } from '@/actions/production-dispatch';
import { NativeSelect } from '@/components/ui/native-select';

// 业主 2026-12-04 规则 4（含选项 A：生产师傅本人）：该日已锁定日结的人只能在已计基线之上增加，增加部分另记待补发。
// persisted = 数据库已有参与人（负责人、原工资行或已有待补发）；本次新增、尚未提交的行可改选或移除。
// corrected = 登记已更正为未实际生产；默认不提交，管理员确认重新参加（rejoined）后才登记提成并恢复发薪依据。
type Allocation = { workerId: string; name: string; amount: string; revision: number; locked?: boolean; settledAmount?: string | null; persisted?: boolean; corrected?: boolean; rejoined?: boolean };
export function ProductionWageForm({ jobId, owner, wages, workers, lockedWorkerIds = [], settledBaselines = {} }: {
  jobId: string; owner: { id: string; name: string }; wages: Allocation[]; workers: Array<{ id: string; name: string }>;
  lockedWorkerIds?: string[]; settledBaselines?: Record<string, string | null>;
}) {
  const lockedRow = (row: Allocation): Allocation => lockedWorkerIds.includes(row.workerId)
    ? { ...row, locked: true, settledAmount: settledBaselines[row.workerId] ?? '0.00', amount: row.amount || (settledBaselines[row.workerId] ?? '0.00') } : { ...row, locked: false, settledAmount: null };
  // 负责人在已结算日补登记时没有工资行，仍须提交负责人行，否则服务端整单拒绝。
  const [rows, setRows] = useState<Allocation[]>(() => (wages.some(row => row.workerId === owner.id) ? wages
    : [{ workerId: owner.id, name: owner.name, amount: settledBaselines[owner.id] ?? '', revision: -1 }, ...wages]).map(row => lockedRow({ ...row, persisted: true })));
  const submitted = rows.filter(row => !row.corrected || row.rejoined);
  const absent = rows.filter(row => row.corrected && !row.rejoined);
  const [requestKey] = useState(() => globalThis.crypto.randomUUID());
  const [reviewing, setReviewing] = useState(false);
  const [reason, setReason] = useState('');
  const [state, action, pending] = useRecoverableActionState(allocateProductionWagesAction, toNotOk);
  return <form action={reviewing ? action : undefined} onSubmit={event => { if (!reviewing) { event.preventDefault(); setReviewing(true); } }} onReset={event => event.preventDefault()} aria-busy={pending} className="space-y-3">
    <input type="hidden" name="payload" value={JSON.stringify({ jobId, requestKey, reason, allocations: submitted.map(row => ({ workerId: row.workerId, amount: row.amount, expectedRevision: row.revision, expectedSettledAmount: row.locked ? row.settledAmount : null, ...(row.rejoined ? { rejoined: true } : {}) })) })} />
    <h3 className="font-medium">登记最终提成</h3>
    <p className="text-sm text-muted-foreground">填写本次生产各人的最终应得金额。{lockedWorkerIds.length > 0 && '已锁定日结的师傅只能增加提成，增加部分记为待补发，原结算不变。'}</p>
    <fieldset disabled={pending || reviewing || state?.ok} className="space-y-3">
    {rows.map((row, index) => <div key={index} className="grid min-w-0 gap-2 sm:grid-cols-[1fr_1fr_auto]">
      {row.corrected && <div className="min-w-0 sm:col-span-3">
        <p className="break-words text-sm text-muted-foreground">{row.name}：登记已更正为未实际生产，本次按未参加处理，不登记提成。</p>
        <label className="flex min-h-11 items-start gap-1 text-sm"><Checkbox className="-ml-3" checked={!!row.rejoined} onCheckedChange={checked => setRows(current => current.map((item, i) => i === index ? { ...item, rejoined: checked } : item))} /><span className="min-w-0 break-words py-3">确认 {row.name} 重新参加了本次生产，当日恢复发薪依据</span></label>
      </div>}
      {(!row.corrected || row.rejoined) && <>{row.persisted ? <label htmlFor={`${jobId}-wage-${index}`} className="flex min-h-11 items-center">{row.name}</label> : <NativeSelect aria-label={`参与师傅 ${index + 1}`} className="min-w-0" value={row.workerId} required onChange={event => setRows(current => current.map((item, i) => i !== index ? item : lockedRow({ ...item, amount: '', workerId: event.target.value, name: workers.find(worker => worker.id === event.target.value)?.name ?? '' })))}><option value="">选择协作师傅</option>{workers.filter(worker => !rows.some((other, i) => i !== index && other.workerId === worker.id)).map(worker => <option key={worker.id} value={worker.id}>{worker.name}</option>)}</NativeSelect>}
      <div className="min-w-0 space-y-1">
        <Input id={`${jobId}-wage-${index}`} aria-label={`${row.name || '协作师傅'}最终提成（元）`} aria-describedby={row.locked ? `${jobId}-wage-${index}-settled` : undefined} className="min-h-11" type="number" step="0.01"
          min={row.locked ? row.settledAmount ?? '0' : '0'} max="9999999999.99" value={row.amount} required
          onChange={event => setRows(current => current.map((item, i) => i === index ? { ...item, amount: event.target.value } : item))} />
        {row.locked && <p id={`${jobId}-wage-${index}-settled`} className="text-xs text-muted-foreground">{`该日工资已结算 ${formatMoney(row.settledAmount ?? '0')}，只能增加，增加部分记为待补发`}</p>}
      </div></>}
      {!row.persisted && <Button type="button" variant="outline" className="min-h-11" onClick={() => setRows(current => current.filter((_, i) => i !== index))}>移除协作师傅</Button>}
    </div>)}
    <Button type="button" variant="outline" className="min-h-11" disabled={pending || rows.length >= 20 || state?.ok} onClick={() => setRows(current => [...current, { workerId: '', name: '', amount: '', revision: -1 }])}>添加协作师傅提成</Button>
    <div className="space-y-1"><label htmlFor={`${jobId}-wage-reason`}>金额依据</label><Input id={`${jobId}-wage-reason`} className="min-h-11" value={reason} maxLength={500} required onChange={event => setReason(event.target.value)} /></div>
    </fieldset>
    {reviewing && <section className="space-y-2 border-t pt-3" aria-label="核对提成金额"><h4 className="font-medium">核对最终提成</h4>{absent.map(row => <p key={row.workerId} className="break-words">{row.name}：未参加本次生产，不登记提成</p>)}{submitted.map(row => {
      if (row.locked) {
        const increase = new Decimal(row.amount || '0').minus(row.settledAmount || '0');
        return <p key={row.workerId} className="break-words">{row.name}：已结算 {formatMoney(row.settledAmount ?? '0')} → {formatMoney(row.amount)}{increase.gt(0) ? `（待补发 ${formatMoneyDelta(increase)}，是否被当日保底抵扣以登记后显示为准）` : '（不变）'}</p>;
      }
      const before = wages.find(wage => wage.workerId === row.workerId)?.amount;
      const difference = new Decimal(row.amount || '0').minus(before || '0');
      return <p key={row.workerId} className="break-words">{row.name}：{before ? formatMoney(before) : '待补录'} → {formatMoney(row.amount)}（变动 {formatMoney(difference)}）{row.rejoined && '，确认重新参加'}</p>;
    })}<p className="break-words">金额依据：{reason}</p></section>}
    <div className="flex flex-wrap gap-2"><Button type="submit" className="min-h-11" disabled={pending || state?.ok}>{!reviewing ? '核对提成' : pending ? '正在登记…' : '登记提成'}</Button>{reviewing && <Button type="button" variant="outline" className="min-h-11" disabled={pending || state?.ok} onClick={() => setReviewing(false)}>返回修改</Button>}</div>
    {state && <p role="status" className={state.ok ? 'text-muted-foreground' : 'text-destructive'}>{state.message}{reloginLink(state.message)}</p>}
  </form>;
}

'use client';

import { useState, useTransition } from 'react';
import { confirmHistoricalBlankPriceAction } from '@/actions/historical-blank-price';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Disclosure, DisclosureIndicator, DisclosureSummary } from '@/components/ui/disclosure';
import { ConfirmActionController, ConfirmActionDialog, DisabledReason, recoverableCall, reloginLink, toStatusError } from '@/components/ui-business';
import { useOrderOperationResult } from './OrderOperationResult';

type Props = {
  orderId: string;
  orderRevision: number;
  priceRevision: number;
  // label 由 orderItemRowLabel 生成：同一设计款的规格行共用款名，靠序号与规格区分。
  items: Array<{ id: string; label: string; unitPrice: string | null }>;
};

// base 记录开始填写时已保存的单价，用来发现填写期间被其他操作改过的款式。
type Draft = { value: string; base: string | null };

export function HistoricalBlankPriceEditor(props: Props) {
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  const [reasons, setReasons] = useState<Record<string, string>>({});
  const [message, setMessage] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();
  const operationResult = useOrderOperationResult();
  return <Disclosure className="space-y-3 border-t pt-3">
    <DisclosureSummary className="min-h-11 cursor-pointer gap-2 py-3 text-sm font-medium">历史材料单价<DisclosureIndicator /></DisclosureSummary>
    {message ? <p role="status" className="text-sm">{message}{reloginLink(message)}</p> : null}
    {props.items.map((item) => {
      const draft = drafts[item.id];
      const value = draft?.value ?? item.unitPrice ?? '';
      const savedChanged = draft !== undefined && draft.base !== item.unitPrice;
      return <div key={item.id} className="flex min-w-0 flex-wrap items-end gap-3 border-b pb-3 last:border-b-0">
        <label className="min-w-0 flex-1 space-y-1 text-sm">
          <span className="admin-wrap-anywhere">{item.label}：材料单价（元 / 个，最多四位小数）</span>
          <Input inputMode="decimal" value={value} placeholder="待核价" disabled={pending}
            onChange={(event) => {
              const next = event.target.value;
              setDrafts((previous) => ({ ...previous,
                [item.id]: { value: next, base: previous[item.id]?.base ?? item.unitPrice } }));
            }} />
          {savedChanged ? <span role="status" className="block text-warning">
            已保存的材料单价已更新为 {item.unitPrice ? `${item.unitPrice} 元 / 个` : '待核价'}，请核对后再确认。
          </span> : null}
        </label>
        {!value.trim() && !pending ? <DisabledReason cause="prerequisite" reason="先填写材料单价。">
          <Button variant="outline" disabled>确认材料单价</Button>
        </DisabledReason> : <ConfirmActionController level="L3" reasonLabel="定价依据"
          reason={reasons[item.id] ?? ''} onReasonChange={(next) => setReasons((previous) => ({ ...previous, [item.id]: next }))} disabled={pending}
          trigger={<Button variant="outline">确认材料单价</Button>}
          onConfirm={(reason) => startTransition(async () => {
            operationResult?.clear();
            const result = await recoverableCall(() => confirmHistoricalBlankPriceAction({ orderId: props.orderId, itemId: item.id,
              expectedOrderRevision: props.orderRevision, expectedPriceRevision: props.priceRevision,
              unitPrice: value, reason }), toStatusError);
            if (result.status === 'success') {
              setReasons((previous) => ({ ...previous, [item.id]: '' }));
              // 只清除已确认这一款的输入，其他款式继续保留。
              setDrafts((previous) => Object.fromEntries(Object.entries(previous).filter(([id]) => id !== item.id)));
            }
            if (result.status === 'success' && operationResult) {
              operationResult.report({ title: '材料单价已确认', priceRevision: props.priceRevision + 1 });
              setMessage(null);
            } else setMessage(result.status === 'success' ? '材料单价已确认' : result.message);
          })}>
          <ConfirmActionDialog action="确认材料单价"
            changes={[{ label: item.label, old: item.unitPrice ? `${item.unitPrice} 元 / 个` : '待核价', new: `${value} 元 / 个` }]}
            consequences={['当前单价未启用时，原款式重算使用此材料单价；本次不改变已确认工单金额。']}
            confirmText="确认材料单价" />
        </ConfirmActionController>}
      </div>;
    })}
  </Disclosure>;
}

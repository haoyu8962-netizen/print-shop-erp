'use client';

import { useEffect, useRef, useState } from 'react';
import type { OrderCommercialDetailMutationResult } from '@/actions/order.types';
import { Button } from '@/components/ui/button';
import { ActionNotice, isSessionExpired, SESSION_EXPIRED_MESSAGE, toStatusError } from '@/components/ui-business';

type Result = OrderCommercialDetailMutationResult | null;
type Action = (previous: Result, input: unknown) => Promise<OrderCommercialDetailMutationResult>;

/** 各浏览器在请求发不出去，或响应传到一半中断时的错误信息。 */
const NETWORK_FAILURE =
  /^(Failed to fetch|Load failed|network error|Error in input stream|The network connection was lost\.?|NetworkError when attempting to fetch resource\.?)$/i;

/** 响应不是 Server Action 结果时 Next 的固定说明；登录页属于这一种，纯文本的网关错误则带有自己的正文。 */
const UNRECOGNIZED_RESPONSE = 'An unexpected response was received from the server.';

/**
 * LOST：请求没有得到完整响应（断网、中断、超时），或收到纯文本的网关错误。
 * UNRECOGNIZED：收到的是网页（登录页或网关错误页）。
 * THROWN：Server Action 抛出的错误、Next 的跳转（都带 digest）和浏览器端程序错误，交给错误页。
 */
function classifyFailure(error: unknown): 'LOST' | 'UNRECOGNIZED' | 'THROWN' {
  if (!(error instanceof Error) || 'digest' in error) return 'THROWN';
  if (error.name === 'AbortError' || error.name === 'TimeoutError') return 'LOST';
  if (error.name === 'TypeError') return NETWORK_FAILURE.test(error.message) ? 'LOST' : 'THROWN';
  if (error.name !== 'Error') return 'THROWN';
  return error.message === UNRECOGNIZED_RESPONSE ? 'UNRECOGNIZED' : 'LOST';
}

export function useCommercialFeeRecovery() {
  const isInFlight = useRef(false);
  const hasUnknownResultRef = useRef(false);
  const [isPending, setIsPending] = useState(false);
  const [hasUnknownResult, setHasUnknownResult] = useState(false);
  const [latest, setLatest] = useState<{ rowId: string; action: Action } | null>(null);

  async function run(rowId: string, action: Action, previous: Result, input: unknown): Promise<Result> {
    if (isInFlight.current || hasUnknownResultRef.current) return previous;
    setLatest({ rowId, action });
    isInFlight.current = true;
    setIsPending(true);
    try {
      return await action(previous, input);
    } catch (error) {
      const failure = classifyFailure(error);
      if (failure === 'THROWN') throw error;
      // 登录失效的提交在 proxy 就被转走，重新登录后可以再提交；万一已经写入，服务端按价格版本拒绝。
      if (failure === 'UNRECOGNIZED' && await isSessionExpired()) return toStatusError(SESSION_EXPIRED_MESSAGE);
      // A lost response cannot prove a rollback. Never replay this write or
      // clear this guard on draft reset / priceRevision / RSC refresh alone.
      hasUnknownResultRef.current = true;
      setHasUnknownResult(true);
      return null;
    } finally {
      isInFlight.current = false;
      setIsPending(false);
    }
  }

  /** 各行的保存和移除各有结果，只显示最近一次操作的；结果未知时只显示核对提示。 */
  function isLatest(rowId: string, action: Action) {
    return !hasUnknownResult && latest?.rowId === rowId && latest.action === action;
  }

  return { run, isLatest, isPending, hasUnknownResult, isBlocked: isPending || hasUnknownResult };
}

export type CommercialFeeRecovery = ReturnType<typeof useCommercialFeeRecovery>;

export function CommercialFeeRecoveryNotice({ orderId }: { orderId: string }) {
  const notice = useRef<HTMLDivElement>(null);
  useEffect(() => { notice.current?.focus(); }, []);
  return (
    <div ref={notice} tabIndex={-1} aria-label="费用处理结果待核对">
      <ActionNotice
        tone="warning"
        title="暂时无法确认费用处理结果"
        description="本页保留了输入。请在新标签页核对费用记录，再重新加载本页；重新加载会清除尚未保存的输入。"
        action={
          <div className="flex flex-wrap gap-2">
            <Button
              variant="outline"
              nativeButton={false}
              render={<a href={`/orders/${orderId}#commercial-fees`} target="_blank" rel="noopener noreferrer" />}
            >
              在新标签页核对费用
            </Button>
            <Button type="button" variant="outline" onClick={() => window.location.reload()}>
              核对后重新加载
            </Button>
          </div>
        }
      />
    </div>
  );
}

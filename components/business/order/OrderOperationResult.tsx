'use client';

import { createContext, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { ActionNotice } from '@/components/ui-business';

type OperationResult = {
  title: string;
  description?: ReactNode;
  /** 结果对应的价格版本；工单价格再次变化后不再显示，避免留下旧金额。 */
  priceRevision?: number;
};

type OperationResultReporter = {
  report: (result: OperationResult) => void;
  clear: () => void;
};

const OperationResultContext = createContext<OperationResultReporter | null>(null);

/** 表单所在区域提供结果显示位置时返回上报方法；返回 null 时由表单自己显示结果。 */
export function useOrderOperationResult(): OperationResultReporter | null {
  return useContext(OperationResultContext);
}

/**
 * 保存后会随工单版本重建或移除的表单，由这一层保留操作结果。
 * key 只能使用工单、地址或工序编号，不能包含版本，并且没有表单时也要挂载。
 */
export function OrderOperationResult({ priceRevision, children }: {
  priceRevision?: number | null;
  children: ReactNode;
}) {
  const [result, setResult] = useState<OperationResult | null>(null);
  const notice = useRef<HTMLDivElement>(null);
  const reporter = useMemo(() => ({ report: setResult, clear: () => setResult(null) }), []);
  const outdated = result?.priceRevision !== undefined && priceRevision != null && priceRevision > result.priceRevision;

  // 表单收起后页面变短，结果可能位于屏幕上方，需要滚动到可见位置。
  useEffect(() => {
    if (result) notice.current?.scrollIntoView?.({ block: 'nearest' });
  }, [result]);

  return <OperationResultContext.Provider value={reporter}>
    {result && !outdated ? <div ref={notice} className="scroll-my-28">
      <ActionNotice tone="success" title={result.title} description={result.description} />
    </div> : null}
    {children}
  </OperationResultContext.Provider>;
}

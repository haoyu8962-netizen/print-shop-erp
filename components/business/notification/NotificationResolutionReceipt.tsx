'use client';

import { createContext, useCallback, useContext, useState, type ReactNode } from 'react';
import type { NotificationResolutionResult } from '@/actions/owner-notifications.types';
import { ActionNotice } from '@/components/ui-business';

type ResolutionReceipt = { message: string; groupName: string | null };
type ReportResolution = (receipt: ResolutionReceipt) => void;

const ReportResolutionContext = createContext<ReportResolution | null>(null);

/**
 * 待人工处理列表的处置结果显示在表格上方：处置后该行会换成别的操作或移出列表，
 * 行内的提示随之消失，管理员看不到剩余待核对数量和是否已重新入队。
 */
export function NotificationResolutionReceipt({ children }: { children: ReactNode }) {
  const [receipt, setReceipt] = useState<ResolutionReceipt | null>(null);
  return (
    <ReportResolutionContext.Provider value={setReceipt}>
      {receipt ? (
        <ActionNotice
          tone="success"
          title={receipt.message}
          description={receipt.groupName ? `本次处理的群：${receipt.groupName}` : undefined}
        />
      ) : null}
      {children}
    </ReportResolutionContext.Provider>
  );
}

/**
 * 包装处置 action：成功结果交给列表外的提示，返回值照常供行内显示错误。
 * 不在列表内使用时只返回原结果。
 */
export function useReportedResolutionAction(
  action: (
    prev: NotificationResolutionResult | null,
    formData: FormData,
  ) => Promise<NotificationResolutionResult>,
  groupName: string | null,
) {
  const report = useContext(ReportResolutionContext);
  return useCallback(
    async (prev: NotificationResolutionResult | null, formData: FormData) => {
      const result = await action(prev, formData);
      if (result.status === 'success') report?.({ message: result.message, groupName });
      return result;
    },
    [action, groupName, report],
  );
}

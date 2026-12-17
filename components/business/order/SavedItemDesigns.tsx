'use client';

import { useEffect, useState, type ComponentProps } from 'react';
import { listOrderItemDesignsAction } from '@/actions/design-upload';
import { ActionNotice } from '@/components/ui-business';
import { Button } from '@/components/ui/button';
import { DesignUploadPanel } from './DesignUploadPanel';

/** 建单页没有工单详情数据，按已保存的款式读取文件，并在上传、删除后更新同一列表。 */
export function SavedItemDesigns({ orderId, orderItemId, onBusyChange }: {
  orderId: string;
  orderItemId: string;
  onBusyChange?: (busy: boolean) => void;
}) {
  const [designs, setDesigns] = useState<ComponentProps<typeof DesignUploadPanel>['designs'] | null>(null);
  const [failed, setFailed] = useState(false);
  const [readCount, setReadCount] = useState(0);
  const readAgain = () => setReadCount((count) => count + 1);
  useEffect(() => {
    let current = true;
    void listOrderItemDesignsAction(orderItemId).catch(() => null).then((result) => {
      if (!current) return;
      setFailed(!result?.ok);
      if (result?.ok) setDesigns(result.designs);
    });
    return () => { current = false; };
  }, [orderItemId, readCount]);

  return (
    <div className="space-y-3">
      {designs ? (
        <DesignUploadPanel
          orderId={orderId}
          orderItemId={orderItemId}
          designs={designs}
          canEdit
          onBusyChange={onBusyChange}
          onFilesChanged={readAgain}
        />
      ) : failed ? null : (
        <p role="status" className="text-xs text-muted-foreground">正在读取设计文件…</p>
      )}
      {failed ? (
        <ActionNotice
          tone="error"
          title="设计文件列表没有读取成功"
          description="已上传的文件不受影响。请重新读取，核对后再上传或提交。"
          action={<Button type="button" variant="outline" className="min-h-11" onClick={readAgain}>重新读取</Button>}
        />
      ) : null}
    </div>
  );
}

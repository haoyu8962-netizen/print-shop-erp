'use client';

import { useEffect, useState, type ComponentProps } from 'react';
import { listOrderItemDesignsAction } from '@/actions/design-upload';
import { DesignListUnreadNotice, DesignUploadPanel } from './DesignUploadPanel';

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
      {failed ? <DesignListUnreadNotice onReadAgain={readAgain} /> : null}
    </div>
  );
}

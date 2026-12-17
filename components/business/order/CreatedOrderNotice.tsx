'use client';

import Link from 'next/link';
import { useId } from 'react';
import { Button, buttonVariants } from '@/components/ui/button';
import { cn } from '@/lib/utils';

/** 工单已建但后续步骤未完成时的说明和入口，复核窗口与表单下方共用。 */
export function CreatedOrderNotice({
  order,
  error,
  uploading,
  uploadProgress,
  pendingFileCount,
  onNavigate,
  onContinue,
  className,
}: {
  order: { orderId: string; orderNo: string };
  error: string | null;
  uploading: boolean;
  uploadProgress: { completed: number; total: number } | null;
  pendingFileCount: number;
  onNavigate?: (event: { preventDefault(): void }) => void;
  onContinue?: () => void;
  className?: string;
}) {
  const headingId = useId();
  return (
    <section
      aria-labelledby={headingId}
      className={cn(
        'rounded-xl border p-4',
        error ? 'border-warning/50 bg-warning/10' : 'border-primary/30 bg-primary/5',
        className,
      )}
    >
      <p id={headingId} className="font-semibold text-foreground">工单草稿已创建</p>
      <p className="mt-1 break-words text-sm text-muted-foreground">{order.orderNo}</p>
      {uploading && uploadProgress ? (
        <p role="status" aria-live="polite" className="mt-1 text-sm text-muted-foreground">
          正在上传设计文件：{uploadProgress.completed} / {uploadProgress.total}
        </p>
      ) : null}
      {error ? (
        <div role="alert" className="mt-1 space-y-1 break-words text-sm text-warning-foreground">
          <p>{error}</p>
          {pendingFileCount > 0 ? (
            <p>{pendingFileCount} 个设计文件尚未上传，离开或刷新后需要重新选择。</p>
          ) : null}
          {onContinue ? <p>本页内容不能再修改，需要调整时请打开工单。</p> : null}
        </div>
      ) : null}
      {!uploading && error ? (
        <div className="mt-3 flex flex-wrap gap-2">
          {onContinue ? <Button type="button" className="min-h-11" onClick={onContinue}>继续完成</Button> : null}
          <Link
            href={`/orders/${order.orderId}`}
            onNavigate={onNavigate}
            className={cn(buttonVariants({ variant: 'outline' }), 'min-h-11')}
          >
            打开工单
          </Link>
        </div>
      ) : null}
    </section>
  );
}

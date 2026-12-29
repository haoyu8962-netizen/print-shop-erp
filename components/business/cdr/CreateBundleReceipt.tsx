'use client';

import { Suspense, use } from 'react';
import { useRouter } from 'next/navigation';
import type { CreateBundleResult } from '@/actions/foreman-cdr.types';
import type { CdrHistoryRow } from '@/lib/cdr/history';
import { Button } from '@/components/ui/button';
import { EnvNotice, LongTaskReceipt } from '@/components/ui-business';

/** 与下方记录同一次读取的最近下载包；读取失败时为 null。 */
export type RecentBundleSnapshot = { now: string; bundles: readonly CdrHistoryRow[] } | null;
// 回执显示在表单卡片里，不再套一层边框。
const RECEIPT_CLASS = 'rounded-md border-0 bg-muted shadow-none';
type AcceptedResult = Extract<CreateBundleResult, { status: 'queued' | 'success' }>;

/** 本次提交的下载包状态，随下方记录一起更新；记录读取中或读取失败时显示提交时的结果。 */
export function CreateBundleReceipt({ result, recentBundles }: {
  result: AcceptedResult;
  recentBundles: Promise<RecentBundleSnapshot>;
}) {
  return (
    <Suspense fallback={<Receipt result={result} snapshot={null} />}>
      <CurrentReceipt result={result} recentBundles={recentBundles} />
    </Suspense>
  );
}

function CurrentReceipt({ result, recentBundles }: {
  result: AcceptedResult;
  recentBundles: Promise<RecentBundleSnapshot>;
}) {
  return <Receipt result={result} snapshot={use(recentBundles)} />;
}

function Receipt({ result, snapshot }: { result: AcceptedResult; snapshot: RecentBundleSnapshot }) {
  const router = useRouter();
  const bundle = snapshot?.bundles.find((row) => row.id === result.bundleId);
  const taskId = result.status === 'queued' ? result.jobId : result.bundleId;

  if (bundle?.status === 'FAILED') {
    return (
      <LongTaskReceipt
        className={RECEIPT_CLASS}
        taskId={taskId}
        status="failed"
        title="下载包生成失败"
        description={bundle.failureMessage ?? undefined}
      />
    );
  }
  if (bundle?.revokedAt) {
    return (
      <LongTaskReceipt
        className={RECEIPT_CLASS}
        taskId={taskId}
        status="expired"
        title="下载包已撤销"
        description="原下载链接已失效；如仍需交付，请重新生成。"
      />
    );
  }
  if (bundle ? bundle.status === 'PENDING' : result.status === 'queued') {
    return (
      <LongTaskReceipt
        className={RECEIPT_CLASS}
        taskId={taskId}
        status="accepted"
        title={`已受理：正在生成 ${result.fileCount} 个 CDR 文件`}
        description="可以离开页面；完成后会出现在下方“最近生成的下载包”。"
        action={
          <Button type="button" variant="outline" onClick={() => router.refresh()}>
            刷新进度
          </Button>
        }
      />
    );
  }

  const submitted = result.status === 'success' ? result : null;
  const expiresAt = bundle?.expiresAt ?? submitted?.expiresAt;
  if (bundle && snapshot && bundle.expiresAt <= snapshot.now) {
    return (
      <LongTaskReceipt
        className={RECEIPT_CLASS}
        taskId={taskId}
        status="expired"
        title="下载包已过期"
        description="原下载链接已失效；如仍需交付，请重新生成。"
      />
    );
  }
  const downloadUrl = bundle?.downloadUrl || submitted?.downloadUrl;
  const isMock = bundle?.isMock ?? submitted?.isMock;
  return (
    <div className="space-y-3">
      <LongTaskReceipt
        className={RECEIPT_CLASS}
        taskId={taskId}
        status="ready"
        title={`已生成 ${result.fileCount} 个 CDR 文件的下载包`}
        description={downloadUrl || isMock ? '可以离开页面；之后仍可从下方“最近生成的下载包”取回。' : '下载链接需要重新生成。'}
        expiresAt={expiresAt}
        action={downloadUrl ? (
          <div className="min-w-0 space-y-2 text-sm">
            <p className="break-all font-mono text-xs">
              <a
                href={downloadUrl}
                className="underline underline-offset-2"
                rel="noreferrer"
              >
                {downloadUrl}
              </a>
            </p>
            <Button
              render={<a href={downloadUrl} rel="noreferrer" />}
              nativeButton={false}
              variant="outline"
            >
              打开下载链接
            </Button>
          </div>
        ) : undefined}
      />
      {isMock ? (
        <EnvNotice>
          文件存储尚未启用，当前下载地址不可用。
        </EnvNotice>
      ) : null}
    </div>
  );
}

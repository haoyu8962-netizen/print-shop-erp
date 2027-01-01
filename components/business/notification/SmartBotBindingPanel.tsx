'use client';

import { useRouter } from 'next/navigation';
import { useState, useTransition } from 'react';
import { createSmartBotBindingCodeAction } from '@/actions/owner-notifications';
import { Button } from '@/components/ui/button';
import { ActionNotice, MetaList, PendingButton, useCopyToClipboard, failureTitle, recoverableCall, reloginLink, toStatusError } from '@/components/ui-business';
import { formatDateTimeShanghai } from '@/lib/format/dates';

type BindingCodeReceipt = {
  bindingCode: string;
  expiresAt: string;
};

type Props = {
  channelId: string;
  isBound: boolean;
  targetMasked: string | null;
  boundAt: string | null;
};

export function SmartBotBindingPanel({
  channelId,
  isBound,
  targetMasked,
  boundAt,
}: Props) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [receipt, setReceipt] = useState<BindingCodeReceipt | null>(null);
  const [error, setError] = useState<string | null>(null);
  const { feedback: copyStatus, copy, reset: resetCopyStatus } = useCopyToClipboard();

  function generateBindingCode() {
    setError(null);
    resetCopyStatus();
    startTransition(async () => {
      const result = await recoverableCall(() => createSmartBotBindingCodeAction(channelId), toStatusError);
      if (result.status === 'success') {
        setReceipt({
          bindingCode: result.bindingCode,
          expiresAt: result.expiresAt,
        });
        return;
      }
      setReceipt(null);
      setError(result.message);
    });
  }

  async function copyBindingCode() {
    if (!receipt) return;
    await copy(receipt.bindingCode, '绑定码');
  }

  function refreshBindingStatus() {
    // A refresh can preserve this Client Component's local state. Drop the
    // one-time plaintext before asking the server for the newly bound state.
    setReceipt(null);
    resetCopyStatus();
    router.refresh();
  }

  return (
    <section
      className="space-y-4 rounded-xl border bg-card p-4 shadow-sm"
      aria-labelledby="smart-bot-binding-title"
    >
      <div className="space-y-1">
        <h2 id="smart-bot-binding-title" className="font-semibold">
          绑定企业微信群
        </h2>
        {!isBound ? <p className="text-sm">
          <strong className="font-medium text-warning-foreground">尚未绑定</strong>
          <span className="ml-2 text-muted-foreground">生成绑定码，在目标企业微信群 @机器人并发送完整绑定码。</span>
        </p> : null}
      </div>

      {isBound ? (
        <div className="space-y-2">
          <ActionNotice
            tone="success"
            title="已绑定企业微信群"
            description={
              <MetaList>
                <span className="font-mono">
                  {targetMasked ?? '目的地已隐藏'}
                </span>
                {boundAt ? `${formatDateTimeShanghai(new Date(boundAt))} 绑定` : null}
              </MetaList>
            }
          />
          <p className="text-xs text-muted-foreground">
            如需换群，请新建通知目标。
          </p>
        </div>
      ) : null}

      {receipt && !isBound ? (
        <div className="space-y-3">
          <div className="space-y-1">
            <p className="text-sm font-medium">一次性绑定码</p>
            <code className="block break-all rounded-md bg-muted px-3 py-2 text-sm select-all">
              {receipt.bindingCode}
            </code>
            <p className="text-xs text-muted-foreground">
              有效期至 {formatDateTimeShanghai(new Date(receipt.expiresAt))}，重新生成后旧码失效。
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button type="button" variant="outline" onClick={copyBindingCode}>
              复制绑定码
            </Button>
            <Button type="button" variant="ghost" onClick={refreshBindingStatus}>
              我已发送，刷新绑定状态
            </Button>
          </div>
          <p
            role="status"
            aria-live="polite"
            className="text-xs text-muted-foreground"
          >
            {copyStatus?.message}
          </p>
        </div>
      ) : null}

      {error ? (
        <ActionNotice tone="error" title={failureTitle('绑定码生成失败', error)} description={error} action={reloginLink(error)} />
      ) : null}

      <div className="flex flex-wrap items-center gap-2">
        {!isBound ? (
          <PendingButton
            type="button"
            pending={pending}
            pendingLabel="正在生成…"
            onClick={generateBindingCode}
          >
            生成一次性绑定码
          </PendingButton>
        ) : null}
        {!receipt ? (
          <Button type="button" variant="ghost" onClick={() => router.refresh()}>
            刷新绑定状态
          </Button>
        ) : null}
      </div>
    </section>
  );
}

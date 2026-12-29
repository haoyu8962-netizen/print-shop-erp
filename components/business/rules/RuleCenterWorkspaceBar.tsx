'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { usePathname, useSearchParams } from 'next/navigation';
import { buttonVariants } from '@/components/ui/button';
import {
  RULE_CENTER_HREFS,
  priceVersionsHref,
} from '@/lib/navigation/rule-center';

export type RuleCenterPriceVersionStream = {
  key: 'processing' | 'logistics';
  label: '加工费' | '物流费';
  currentVersion: number | null;
  draftVersion: number | null;
  draftId: string | null;
  scheduledVersion: number | null;
};

export type RuleCenterPriceVersionSummary = {
  state: 'ready' | 'hidden' | 'unavailable';
  streams: readonly RuleCenterPriceVersionStream[];
};

const EMPTY_VERSION_SUMMARY: RuleCenterPriceVersionSummary = {
  state: 'hidden',
  streams: [],
};

const PRICE_WORKSPACE_PATHS = [
  RULE_CENTER_HREFS.customerPricing,
  RULE_CENTER_HREFS.priceVersions,
] as const;

function isPriceWorkspacePath(pathname: string): boolean {
  return PRICE_WORKSPACE_PATHS.some(
    (href) => pathname === href || pathname.startsWith(`${href}/`),
  );
}

// 纯视图切换参数（客户计价板块 / 定位某条规则）不改变版本状态，不触发版本
// 摘要重取（审查 #42）；其余参数（start/purpose/draft 等可能伴随草稿变化）照旧刷新。
const VIEW_ONLY_PARAMS = new Set(['section', 'focus']);

export function priceWorkspaceNavigationKey(
  pathname: string,
  searchParams: Pick<URLSearchParams, 'toString'>,
): string {
  const relevant = new URLSearchParams(searchParams.toString());
  for (const key of VIEW_ONLY_PARAMS) relevant.delete(key);
  relevant.sort();
  return `${pathname}?${relevant.toString()}`;
}

function PriceStreamStatus({
  stream,
}: {
  stream: RuleCenterPriceVersionStream;
}) {
  return (
    <span className="inline-flex items-center gap-1.5">
      <span className="text-foreground">{stream.label}</span>
      <span>{stream.currentVersion !== null ? '默认价格' : '暂无生效版'}</span>
      {stream.draftVersion !== null ? (
        <span className="font-medium text-warning-foreground">待发布</span>
      ) : null}
      {stream.scheduledVersion !== null ? (
        <span className="font-medium text-info-foreground">待生效</span>
      ) : null}
    </span>
  );
}

export function RuleCenterWorkspaceBar({
  priceVersionSummary: initialPriceVersionSummary,
  loadPriceVersionSummary,
}: {
  priceVersionSummary?: RuleCenterPriceVersionSummary;
  loadPriceVersionSummary?: () => Promise<RuleCenterPriceVersionSummary>;
}) {
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const isPriceWorkspace = isPriceWorkspacePath(pathname);
  const isVersionPage = pathname === RULE_CENTER_HREFS.priceVersions;
  const navigationKey = priceWorkspaceNavigationKey(pathname, searchParams);
  const [loadedPriceVersionSummary, setLoadedPriceVersionSummary] =
    useState<RuleCenterPriceVersionSummary>(EMPTY_VERSION_SUMMARY);
  const priceVersionSummary =
    initialPriceVersionSummary ?? loadedPriceVersionSummary;

  useEffect(() => {
    if (
      !isPriceWorkspace ||
      initialPriceVersionSummary ||
      !loadPriceVersionSummary
    ) {
      return;
    }

    let isActive = true;

    void loadPriceVersionSummary().then((summary) => {
      if (isActive) setLoadedPriceVersionSummary(summary);
    });

    return () => {
      isActive = false;
    };
  }, [
    initialPriceVersionSummary,
    isPriceWorkspace,
    loadPriceVersionSummary,
    navigationKey,
  ]);

  if (!isPriceWorkspace) return null;

  const draftStreams = priceVersionSummary.streams.filter(
    (stream) => stream.draftId !== null,
  );
  const publishHref =
    draftStreams.length === 1
      ? priceVersionsHref(draftStreams[0]?.draftId ?? undefined)
      : RULE_CENTER_HREFS.priceVersions;

  return (
    <header
      className="admin-sticky-below-header sticky z-10 mb-4 flex min-h-11 min-w-0 flex-wrap items-center justify-between gap-x-4 gap-y-2 border-b bg-background py-1.5 text-sm text-muted-foreground"
      aria-label="规则中心版本与发布"
    >
      {priceVersionSummary.state === 'ready' ? (
        <div
          className="flex min-w-0 flex-wrap gap-x-4 gap-y-1"
          aria-label="客户价目版本状态"
        >
          {priceVersionSummary.streams.map((stream) => (
            <PriceStreamStatus key={stream.key} stream={stream} />
          ))}
        </div>
      ) : priceVersionSummary.state === 'unavailable' ? (
        <span>版本状态暂不可用</span>
      ) : null}

      {!isVersionPage ? (
        <nav
          aria-label="规则中心审阅与发布"
          className="ml-auto flex shrink-0 items-center gap-2"
        >
          <Link
            href={RULE_CENTER_HREFS.priceVersions}
            prefetch={false}
            aria-label="审阅价格版本变更"
            className={buttonVariants({ variant: 'ghost' })}
          >
            {draftStreams.length > 0
              ? `${draftStreams.length} 份草稿`
              : '审阅变更'}
          </Link>

          {draftStreams.length > 0 ? (
            <Link
              href={publishHref}
              prefetch={false}
              aria-label="进入价格版本发布"
              className={buttonVariants({ variant: 'outline' })}
            >
              发布
            </Link>
          ) : null}
        </nav>
      ) : null}
    </header>
  );
}

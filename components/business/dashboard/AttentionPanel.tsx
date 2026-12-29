import Link from 'next/link';
import type { ReactNode } from 'react';
import {
  attentionHref,
  ATTENTION_TITLES,
  type AttentionKind,
} from '@/lib/dashboard/attention';

export function AttentionPanel({
  kind,
  count,
  emptyText,
  children,
}: {
  kind: AttentionKind;
  count: number;
  emptyText: string;
  children: ReactNode;
}) {
  return (
    <section
      data-slot={`dashboard-watchlist-${kind}`}
      aria-label={ATTENTION_TITLES[kind]}
      className="min-w-0"
    >
      <header className="flex min-h-11 min-w-0 items-center gap-2 border-b">
        <h2 className="text-sm font-semibold">{ATTENTION_TITLES[kind]}</h2>
        {count > 0 ? (
          <>
            <span className="shrink-0 font-sans text-sm tabular-nums text-muted-foreground">
              {count} 条
            </span>
            <Link
              prefetch={false}
              href={attentionHref(kind)}
              aria-label={`查看全部${ATTENTION_TITLES[kind]}`}
              className="ml-auto inline-flex min-h-11 shrink-0 items-center text-sm font-medium text-primary underline-offset-2 hover:underline"
            >
              查看全部
            </Link>
          </>
        ) : null}
      </header>
      {count === 0 ? (
        <p className="py-3 text-sm text-muted-foreground">{emptyText}</p>
      ) : (
        <ul className="divide-y">{children}</ul>
      )}
    </section>
  );
}

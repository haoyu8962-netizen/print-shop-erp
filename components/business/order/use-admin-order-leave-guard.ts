'use client';

import { useCallback, useEffect, useRef } from 'react';

type NavigationResult = {
  committed: Promise<unknown>;
  finished: Promise<unknown>;
};

type BrowserNavigation = EventTarget & {
  traverseTo: (key: string) => NavigationResult;
};

type BrowserNavigateEvent = Event & {
  navigationType: string;
  destination: { key: string; url: string; sameDocument: boolean };
};

export type PendingOrderEditorNavigation = {
  href: string;
  /** 被点击的链接；浏览器前进和后退时为空。 */
  source: HTMLAnchorElement | null;
  /** 重放原来的点击或历史跳转，之后不再拦截。 */
  resume: () => void;
};

export function isDifferentOrderEditorPage(
  current: string,
  next: string,
): boolean {
  const from = new URL(current);
  const to = new URL(next, from);
  return (
    from.origin === to.origin &&
    (from.pathname !== to.pathname || from.search !== to.search)
  );
}

/**
 * Guard order drafts (admin editor, sales editor and order creation) against
 * links anywhere in the document, including the sidebar and breadcrumb outside
 * the page, without inserting duplicate history entries or replacing Next's
 * history state. Navigation API cancellation happens before App Router
 * receives popstate, so cancelling keeps both the URL and the draft in place.
 * Older browsers retain link and full-document beforeunload protection.
 */
export function useAdminOrderLeaveGuard({
  protectedLeave,
  onBlocked,
}: {
  protectedLeave: boolean;
  onBlocked: (navigation: PendingOrderEditorNavigation) => void;
}): { allowNavigation: () => void } {
  const released = useRef(false);
  const allowNavigation = useCallback(() => {
    released.current = true;
  }, []);

  useEffect(() => {
    if (!protectedLeave) return;
    released.current = false;
  }, [protectedLeave]);

  useEffect(() => {
    if (!protectedLeave) return;
    const beforeUnload = (event: BeforeUnloadEvent) => {
      if (released.current) return;
      event.preventDefault();
      event.returnValue = '';
    };
    const onClick = (event: MouseEvent) => {
      if (
        released.current ||
        event.defaultPrevented ||
        event.button !== 0 ||
        event.metaKey ||
        event.ctrlKey ||
        event.shiftKey ||
        event.altKey ||
        !(event.target instanceof Element)
      )
        return;
      const link = event.target.closest<HTMLAnchorElement>('a[href]');
      if (
        !link ||
        (link.target && link.target !== '_self') ||
        link.hasAttribute('download') ||
        // 已停用的链接自己会取消跳转。
        link.getAttribute('aria-disabled') === 'true' ||
        !isDifferentOrderEditorPage(location.href, link.href)
      )
        return;
      event.preventDefault();
      event.stopPropagation();
      onBlocked({
        href: link.href,
        source: link,
        resume: () => {
          released.current = true;
          // Replaying the original link preserves Next Link's replace/scroll
          // options instead of converting every action into router.push.
          link.click();
        },
      });
    };
    const navigation = (window as Window & { navigation?: BrowserNavigation })
      .navigation;
    const onNavigate = (rawEvent: Event) => {
      const event = rawEvent as BrowserNavigateEvent;
      if (
        released.current ||
        event.defaultPrevented ||
        event.navigationType !== 'traverse' ||
        !event.cancelable ||
        !event.destination.sameDocument ||
        !isDifferentOrderEditorPage(location.href, event.destination.url)
      )
        return;
      event.preventDefault();
      const { key, url } = event.destination;
      onBlocked({
        href: url,
        source: null,
        resume: () => {
          released.current = true;
          const result = navigation!.traverseTo(key);
          // A second user navigation can abort these promises. Do not turn a
          // cancelled browser traversal into an unhandled application error.
          void result.committed.catch(() => undefined);
          void result.finished.catch(() => {
            released.current = false;
          });
        },
      });
    };
    window.addEventListener('beforeunload', beforeUnload);
    document.addEventListener('click', onClick, true);
    navigation?.addEventListener('navigate', onNavigate);
    return () => {
      window.removeEventListener('beforeunload', beforeUnload);
      document.removeEventListener('click', onClick, true);
      navigation?.removeEventListener('navigate', onNavigate);
    };
  }, [onBlocked, protectedLeave]);

  return { allowNavigation };
}

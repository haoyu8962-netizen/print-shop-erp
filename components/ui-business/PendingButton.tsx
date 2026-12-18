'use client';

import { useEffect, useId, useRef, useState } from 'react';
import { LoaderCircle } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import { ConfirmActionController, ConfirmActionDialog } from './ConfirmActionDialog';

export type PendingButtonProps = Omit<
  React.ComponentProps<typeof Button>,
  'aria-busy' | 'children' | 'ref' | 'render'
> & {
  pending: boolean;
  children: React.ReactNode;
  pendingLabel?: string;
  /** 整组提交语义，渲染在按钮旁。 */
  groupNote?: string;
  /** pending 时离开页面要拦截。 */
  blockNavigation?: boolean;
};

export function PendingButton({
  pending,
  children,
  pendingLabel = '正在保存…',
  groupNote,
  blockNavigation = true,
  type = 'submit',
  disabled,
  form,
  className,
  onClick,
  'aria-describedby': describedBy,
  ...buttonProps
}: PendingButtonProps) {
  const noteId = useId();
  const buttonRef = useRef<HTMLButtonElement | null>(null);
  const navigationSourceRef = useRef<HTMLElement | null>(null);
  const [pendingNavigationHref, setPendingNavigationHref] = useState<
    string | null
  >(null);
  // 同一表单的多个按钮共用等待状态，只有其中一个记下离开目标；本轮结束即清除，
  // 下一轮无论由哪个按钮提交都不会弹出上一轮的离开确认。
  const [seenPending, setSeenPending] = useState(pending);
  if (seenPending !== pending) {
    setSeenPending(pending);
    if (!pending) setPendingNavigationHref(null);
  }

  useEffect(() => {
    const formElement = form
      ? document.getElementById(form)
      : buttonRef.current?.form;
    if (!(formElement instanceof HTMLFormElement)) return;

    const previous = formElement.getAttribute('aria-busy');
    formElement.setAttribute('aria-busy', pending ? 'true' : 'false');
    return () => {
      if (previous === null) formElement.removeAttribute('aria-busy');
      else formElement.setAttribute('aria-busy', previous);
    };
  }, [form, pending]);

  useEffect(() => {
    if (!pending || !blockNavigation) return;
    // 新一轮开始时不沿用上一轮的焦点来源。
    navigationSourceRef.current = null;
    const onLeave = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = '';
    };
    const onInternalNavigate = (event: MouseEvent) => {
      if (
        event.defaultPrevented ||
        event.button !== 0 ||
        event.metaKey ||
        event.ctrlKey ||
        event.shiftKey ||
        event.altKey ||
        !(event.target instanceof Element)
      ) {
        return;
      }
      const anchor = event.target.closest<HTMLAnchorElement>('a[href]');
      if (!anchor || anchor.target === '_blank' || anchor.hasAttribute('download')) {
        return;
      }
      const target = new URL(anchor.href, window.location.href);
      const current = new URL(window.location.href);
      if (
        target.href === current.href ||
        (target.pathname === current.pathname &&
          target.search === current.search &&
          target.hash)
      ) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      navigationSourceRef.current = anchor;
      setPendingNavigationHref(target.href);
    };
    window.addEventListener('beforeunload', onLeave);
    document.addEventListener('click', onInternalNavigate, true);
    return () => {
      window.removeEventListener('beforeunload', onLeave);
      document.removeEventListener('click', onInternalNavigate, true);
    };
  }, [pending, blockNavigation]);

  const ariaDescribedBy = [describedBy, groupNote ? noteId : undefined]
    .filter(Boolean)
    .join(' ') || undefined;

  return (
    <div className="flex min-w-0 flex-wrap items-center gap-2">
      <Button
        ref={buttonRef}
        type={type}
        form={form}
        disabled={disabled || pending}
        aria-busy={pending}
        aria-describedby={ariaDescribedBy}
        className={cn('min-h-11', className)}
        onClick={(event) => {
          // 新一轮由按钮发起的提交不继承上一轮可能残留的离开目标。
          setPendingNavigationHref(null);
          onClick?.(event);
        }}
        {...buttonProps}
      >
        {pending ? (
          <>
            <LoaderCircle className="size-4 animate-spin" aria-hidden />
            {pendingLabel}
          </>
        ) : (
          children
        )}
      </Button>
      {groupNote ? (
        <p id={noteId} className="max-w-sm text-xs text-muted-foreground">
          {groupNote}
        </p>
      ) : null}
      <ConfirmActionController level="L2"
        open={pending && pendingNavigationHref !== null}
        onOpenChange={(open) => {
          if (!open) setPendingNavigationHref(null);
        }}
        focusReturnRef={navigationSourceRef}
        cancelLabel="留在当前页面"
        onConfirm={() => {
          if (pendingNavigationHref) window.location.assign(pendingNavigationHref);
        }}>
        <ConfirmActionDialog action="当前操作仍在提交，仍要离开" changes={[]} consequences={[
          '操作可能已经到达服务器，返回后请先核对结果。',
          '在确认结果前不要重复提交同一操作。',
        ]} confirmText="仍要离开" />
      </ConfirmActionController>
    </div>
  );
}

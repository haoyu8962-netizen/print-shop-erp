'use client';

import { useActionState, useEffect, useRef, useSyncExternalStore } from 'react';
import { returnPathWithLegacyOrderHash } from '@/lib/order/order-link';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  ActionNotice,
  FormMessage,
  PendingButton,
  formMessageA11yProps,
} from '@/components/ui-business';
import { signInWithCredentials, type LoginActionResult } from '@/actions/auth';

function subscribeHash(listener: () => void) {
  window.addEventListener('hashchange', listener);
  return () => window.removeEventListener('hashchange', listener);
}

const inputClassName =
  'border-muted-foreground/80 bg-card dark:bg-card dark:aria-invalid:border-destructive ' +
  'aria-invalid:ring-0 focus-visible:ring-0 focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-ring';

export function LoginForm({ from }: { from: string }) {
  const formRef = useRef<HTMLFormElement>(null);
  const [state, formAction, pending] = useActionState<LoginActionResult | null, FormData>(
    signInWithCredentials,
    null,
  );
  // 旧工单链接的工单号在网址片段里，服务端收不到；脚本就绪后并入返回地址。
  const hash = useSyncExternalStore(subscribeHash, () => window.location.hash, () => '');
  const returnPath = returnPathWithLegacyOrderHash(from, hash);

  const fieldErrors = !pending && state?.status === 'invalid' ? state.fieldErrors : {};
  const usernameError = fieldErrors.username?.[0];
  const passwordError = fieldErrors.password?.[0];
  const generalError = !pending && state?.status === 'error' ? state.message : null;

  useEffect(() => {
    if (!state) return;
    const target = state.status === 'invalid' ? 'input[aria-invalid="true"]' : '#password';
    formRef.current?.querySelector<HTMLInputElement>(target)?.focus();
  }, [state]);

  return (
    <form ref={formRef} action={formAction} aria-busy={pending} noValidate>
      <input type="hidden" name="from" value={returnPath} />

      <Label htmlFor="username" className="mb-2">
        用户名
      </Label>
      <Input
        key={state?.username ?? ''}
        id="username"
        name="username"
        className={inputClassName}
        defaultValue={state?.username ?? ''}
        type="text"
        autoComplete="username"
        autoCapitalize="off"
        autoCorrect="off"
        spellCheck={false}
        required
        disabled={pending}
        {...(usernameError && formMessageA11yProps('username', 'error'))}
      />
      {/* 用字段间距容纳一行提示，文字放大后仍可换行。 */}
      <div className="min-h-8 pt-1 pb-1.5">
        {usernameError && (
          <FormMessage fieldId="username" tone="error" className="break-keep wrap-anywhere">
            {usernameError}
          </FormMessage>
        )}
      </div>

      <Label htmlFor="password" className="mb-2">
        密码
      </Label>
      <Input
        id="password"
        name="password"
        className={inputClassName}
        type="password"
        autoComplete="current-password"
        required
        disabled={pending}
        {...(passwordError && formMessageA11yProps('password', 'error'))}
      />
      <div className="min-h-8 pt-1 pb-1.5">
        {passwordError && (
          <FormMessage fieldId="password" tone="error" className="break-keep wrap-anywhere">
            {passwordError}
          </FormMessage>
        )}
        {generalError && (
          <ActionNotice
            tone="error"
            title={generalError}
            className="gap-2 border-0 bg-transparent p-0 text-sm"
          />
        )}
      </div>

      <PendingButton
        pending={pending}
        pendingLabel="正在登录…"
        blockNavigation={false}
        className="w-full text-base enabled:hover:bg-primary/90 focus-visible:ring-offset-2 focus-visible:ring-offset-background"
      >
        登录
      </PendingButton>
    </form>
  );
}

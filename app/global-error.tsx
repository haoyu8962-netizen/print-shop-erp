'use client';

import { useEffect } from 'react';
import { COMPANY_NAME } from '@/lib/app-brand';
import './globals.css';

const recoveryButton = 'inline-flex min-h-11 min-w-11 items-center justify-center rounded-lg px-3 text-sm font-medium outline-none focus-visible:ring-3 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-card';

export default function GlobalError({
  error,
  retry,
}: {
  error: Error & { digest?: string };
  retry: () => void;
}) {
  useEffect(() => {
    console.error(error);
  }, [error]);

  return (
    <html lang="zh-CN">
      <body className="bg-background text-foreground">
        <title>{`系统暂时无法加载 · ${COMPANY_NAME}`}</title>
        <main className="touch-viewport mx-auto flex min-h-dvh w-full max-w-3xl items-center px-4 py-10 sm:px-6">
          <section
            role="alert"
            aria-live="assertive"
            aria-atomic="true"
            className="w-full rounded-xl border border-destructive/40 bg-card p-5 shadow-sm"
          >
            <h1 className="text-xl font-semibold">系统暂时无法加载</h1>
            <p className="mt-2 text-sm text-balance text-muted-foreground">
              请重新加载；若问题持续，请联系管理员。
            </p>
            {/* 根布局出错时，浏览器仍可直接请求首页。 */}
            <form action="/" method="get" className="mt-4 flex flex-wrap gap-2">
              <button
                type="button"
                onClick={retry}
                className={`${recoveryButton} bg-primary text-primary-foreground`}
              >
                重新加载
              </button>
              <button
                type="submit"
                className={`${recoveryButton} border border-border bg-background hover:bg-muted`}
              >
                返回系统首页
              </button>
            </form>
          </section>
        </main>
      </body>
    </html>
  );
}

'use client';

import { useActionState, type ReactNode } from 'react';
import { unstable_rethrow } from 'next/navigation';

export const RESULT_UNKNOWN_MESSAGE =
  '没有收到处理结果，内容已保留。可能已经保存，请先核对再重试。若登录已过期，请在新标签页重新登录后再提交。';
export const SESSION_EXPIRED_MESSAGE =
  '登录已过期，内容已保留。请在新标签页重新登录，再回到本页提交。';
const READ_FAILED_MESSAGE =
  '没有读取到最新内容，请重试。若登录已过期，请在新标签页重新登录后再试。';

const SESSION_CHECK_TIMEOUT_MS = 5_000;

type RecoverableAction<State, Payload> = (
  previous: Awaited<State> | null,
  payload: Payload,
) => Promise<State>;

/** `MutationResult` 一类以 status 表示结果的表单。 */
export function toStatusError(message: string) {
  return { status: 'error' as const, message };
}

/** 只读取内容、不保存的请求。 */
export function toReadError(message: string) {
  return toStatusError(message === SESSION_EXPIRED_MESSAGE ? message : READ_FAILED_MESSAGE);
}

/** 生产登记一类以 ok 表示结果的表单。 */
export function toNotOk(message: string) {
  return { ok: false, message };
}

/**
 * 登录失效时 proxy 把提交转到 /login，浏览器只得到一个无法识别的响应，与网关错误相同，
 * 因此另行查询会话。查询失败时按结果未知处理。
 */
export async function isSessionExpired(): Promise<boolean> {
  try {
    const response = await fetch('/api/auth/session', {
      cache: 'no-store',
      signal: AbortSignal.timeout(SESSION_CHECK_TIMEOUT_MS),
    });
    return response.ok && (await response.json()) === null;
  } catch {
    return false;
  }
}

/** 直接调用 Server Action 的按钮在 catch 中使用；fallback 说明本操作该怎样核对或重试。 */
export async function callFailureMessage(fallback = RESULT_UNKNOWN_MESSAGE): Promise<string> {
  return (await isSessionExpired()) ? SESSION_EXPIRED_MESSAGE : fallback;
}

/** 提交时断网、网关错误或登录失效，返回该表单的错误结果；Next 的跳转和 not-found 继续抛出。 */
export function recoverableAction<State, Payload>(
  action: RecoverableAction<State, Payload>,
  toFailure: (message: string) => State,
): RecoverableAction<State, Payload> {
  return async (previous, payload) => {
    try {
      return await action(previous, payload);
    } catch (error) {
      unstable_rethrow(error);
      console.error(error);
      return toFailure(await callFailureMessage());
    }
  };
}

/** 在 `startTransition` 中直接调用 Server Action 时使用，失败处理与表单相同。 */
export function recoverableCall<State>(
  call: () => Promise<State>,
  toFailure: (message: string) => State,
): Promise<State> {
  return recoverableAction<State, void>(call, toFailure)(null, undefined);
}

/**
 * 业务表单和操作按钮用它代替 `useActionState`：没有收到处理结果时留在原页并保留内容。
 * 服务端渲染直接使用原 action，脚本就绪前仍可按原生表单提交。
 */
export function useRecoverableActionState<State, Payload>(
  action: RecoverableAction<State, Payload>,
  toFailure: (message: string) => State,
) {
  return useActionState<State | null, Payload>(
    typeof window === 'undefined' ? action : recoverableAction(action, toFailure),
    null,
  );
}

/** 没有收到处理结果时操作可能已经完成，不能使用“未保存”一类标题。 */
export function failureTitle(title: string, message: string): string {
  return message === RESULT_UNKNOWN_MESSAGE ? '没有收到处理结果' : title;
}

/** 提交失败提示旁的登录入口；其他错误不显示。 */
export function reloginLink(message: ReactNode): ReactNode {
  if (message !== RESULT_UNKNOWN_MESSAGE && message !== SESSION_EXPIRED_MESSAGE && message !== READ_FAILED_MESSAGE) return null;
  return (
    <a href="/login" target="_blank" rel="noopener noreferrer" className="flex min-h-11 w-fit items-center underline underline-offset-4">
      在新标签页打开登录页
    </a>
  );
}

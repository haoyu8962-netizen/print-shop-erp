import { renderToString } from 'react-dom/server';
import { notFound, redirect } from 'next/navigation';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  RESULT_UNKNOWN_MESSAGE,
  SESSION_EXPIRED_MESSAGE,
  recoverableAction,
  reloginLink,
  toNotOk,
  toReadError,
  toStatusError,
  useRecoverableActionState,
} from '../useRecoverableActionState';

type Result = { status: 'success' } | { status: 'error'; message: string };
const session = vi.fn<typeof fetch>();
const rejecting = (error: unknown) => recoverableAction<Result, string>(async () => { throw error; }, toStatusError);

beforeEach(() => {
  session.mockReset().mockResolvedValue(Response.json({ user: { id: 'u' } }));
  vi.stubGlobal('fetch', session);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('recoverableAction', () => {
  it('原样传递参数和结果，不查询会话', async () => {
    const action = vi.fn(async (): Promise<Result> => ({ status: 'success' }));
    await expect(recoverableAction<Result, string>(action, toStatusError)(null, '内容')).resolves.toEqual({ status: 'success' });
    expect(action).toHaveBeenCalledWith(null, '内容');
    expect(session).not.toHaveBeenCalled();
  });

  it.each([
    ['跳转', () => redirect('/orders')],
    ['not-found', () => notFound()],
  ])('%s异常继续抛出', async (_name, raise) => {
    const action = recoverableAction<Result, string>(async () => raise(), toStatusError);
    await expect(action(null, '')).rejects.toMatchObject({ digest: expect.stringMatching(/^NEXT_/) });
    expect(session).not.toHaveBeenCalled();
  });

  it('普通异常转为结果未知，并保留原始错误供排查', async () => {
    const error = new TypeError('Failed to fetch');
    await expect(rejecting(error)(null, '')).resolves.toEqual({ status: 'error', message: RESULT_UNKNOWN_MESSAGE });
    expect(console.error).toHaveBeenCalledWith(error);
  });

  it('会话为空时提示重新登录', async () => {
    session.mockResolvedValue(Response.json(null));
    await expect(rejecting(new Error('unexpected response'))(null, '')).resolves.toEqual({ status: 'error', message: SESSION_EXPIRED_MESSAGE });
    expect(session).toHaveBeenCalledWith('/api/auth/session', expect.objectContaining({ cache: 'no-store' }));
  });

  it.each([
    ['断网', () => Promise.reject(new TypeError('Failed to fetch'))],
    ['网关错误', () => Promise.resolve(Response.json(null, { status: 502 }))],
    ['非 JSON 响应', () => Promise.resolve(new Response('<html>'))],
  ])('会话查询遇到%s时按结果未知处理', async (_name, respond) => {
    session.mockImplementation(respond);
    await expect(rejecting(new Error('x'))(null, '')).resolves.toEqual({ status: 'error', message: RESULT_UNKNOWN_MESSAGE });
  });
});

it('只读请求失败不提示可能已经保存，登录失效时仍提示重新登录', () => {
  expect(toReadError(RESULT_UNKNOWN_MESSAGE).message).not.toContain('已经保存');
  expect(toReadError(SESSION_EXPIRED_MESSAGE).message).toBe(SESSION_EXPIRED_MESSAGE);
  expect(toNotOk('提示')).toEqual({ ok: false, message: '提示' });
});

it('登录链接只随本模块的提示显示', () => {
  for (const message of [RESULT_UNKNOWN_MESSAGE, SESSION_EXPIRED_MESSAGE, toReadError(RESULT_UNKNOWN_MESSAGE).message]) {
    expect(renderToString(reloginLink(message))).toContain('href="/login" target="_blank"');
  }
  expect(reloginLink('金额有误')).toBeNull();
  expect(reloginLink(null)).toBeNull();
});

it('服务端渲染保留 Server Action 的原生提交地址', () => {
  const action = Object.assign(async (): Promise<Result> => ({ status: 'success' }), {
    $$FORM_ACTION: () => ({ name: '$ACTION_ID_test', method: 'POST', encType: 'multipart/form-data', data: null }),
  });
  action.bind = () => action;
  function Form() {
    const [, formAction] = useRecoverableActionState<Result, FormData>(action, toStatusError);
    return <form action={formAction}><button>保存</button></form>;
  }
  expect(renderToString(<Form />)).toContain('$ACTION_ID_test');
});

import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import GlobalError from '../global-error';

it('根布局出错时可单独重试，也可由浏览器直接请求首页', () => {
  const frame = document.createElement('iframe');
  document.body.append(frame);
  const doc = frame.contentDocument!;
  const root = createRoot(doc);
  const retry = vi.fn();
  const error = new Error('测试根布局加载失败');
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    flushSync(() => root.render(<GlobalError error={error} retry={retry} />));
    expect(log).toHaveBeenCalledExactlyOnceWith(error);
    const buttons = [...doc.querySelectorAll('button')];
    const home = buttons.find((button) => button.textContent === '返回系统首页')!;
    const form = home.form!;
    const submit = vi.fn((event: SubmitEvent) => event.preventDefault());
    form.addEventListener('submit', submit);

    buttons.find((button) => button.textContent === '重新加载')!.click();
    expect(retry).toHaveBeenCalledOnce();
    expect(submit).not.toHaveBeenCalled();

    home.click();
    expect(submit).toHaveBeenCalledOnce();
    expect(retry).toHaveBeenCalledOnce();
    expect(form.method).toBe('get');
    expect(form.getAttribute('action')).toBe('/');
    expect([...new FormData(form)]).toEqual([]);
  } finally {
    root.unmount();
    frame.remove();
    log.mockRestore();
  }
});

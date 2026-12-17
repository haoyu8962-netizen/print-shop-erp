import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { expect, it } from 'vitest';
import { userEvent } from 'vitest/browser';
import { PreservedBusinessTextField } from '../PreservedBusinessTextField';

const RAW = '触感纸（烫金!B13）';

function mount() {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const render = (rawValue: string) => flushSync(() => root.render(
    <form>
      <PreservedBusinessTextField id="name" label="名称" fallback="未命名" rawValue={rawValue} />
    </form>,
  ));
  render(RAW);
  const form = host.querySelector('form')!;
  return {
    render,
    input: host.querySelector<HTMLInputElement>('#name')!,
    submitted: () => new FormData(form).getAll('name'),
    unmount: () => { root.unmount(); host.remove(); },
  };
}

it('未修改时提交原值，页面刷新后仍提交原值', async () => {
  const field = mount();
  await expect.poll(() => field.input.value).toBe('触感纸');
  expect(field.submitted()).toEqual([RAW]);
  field.render(RAW);
  expect(field.submitted()).toEqual([RAW]);
  field.unmount();
});

it('修改或清空后提交输入框内容，页面刷新不会变回原值', async () => {
  const field = mount();
  await userEvent.fill(field.input, '珠光纸');
  field.render(RAW);
  expect(field.input.value).toBe('珠光纸');
  expect(field.submitted()).toEqual(['珠光纸']);

  await userEvent.clear(field.input);
  field.render(RAW);
  expect(field.submitted()).toEqual(['']);
  field.unmount();
});

it('改回显示的原文字时仍提交原值', async () => {
  const field = mount();
  await userEvent.fill(field.input, '珠光纸');
  await userEvent.fill(field.input, '触感纸');
  expect(field.submitted()).toEqual([RAW]);
  field.unmount();
});

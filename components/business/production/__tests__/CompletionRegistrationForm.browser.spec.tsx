import { flushSync } from 'react-dom';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import '@/app/globals.css';

type ActionState = { ok: boolean; message: string };
const action = vi.hoisted(() => vi.fn<(state: unknown, form: FormData) => Promise<ActionState>>());
vi.mock('@/actions/production-dispatch', () => ({ registerProductionCompletionAction: action }));

const { CompletionRegistrationForm } = await import('../CompletionRegistrationForm');

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  document.documentElement.lang = 'zh-CN';
  host = document.createElement('div');
  host.className = 'mx-auto max-w-xl p-4';
  document.body.append(host);
  root = createRoot(host);
  action.mockReset().mockResolvedValue({ ok: false, message: '测试回执' });
});
afterEach(() => {
  flushSync(() => root.unmount());
  host.remove();
});

const requested = { id: 'job-1', revision: 3, workerName: '王师傅', quantity: '1000', requestedQty: '999', requestReason: '少一个', status: 'REQUESTED', workDate: '2026-12-16' };
const submitted = (index = 0) => Object.fromEntries(action.mock.calls[index]![1].entries());
const declaration = () => page.getByRole('checkbox', { name: /驳回前已核实没有实际生产/ });

describe('管理员核定师傅申报数量', () => {
  it('勾选没有实际生产后按回车不提交核定，只能点驳回', async () => {
    await page.viewport(375, 667);
    flushSync(() => root.render(<CompletionRegistrationForm admin today="2026-12-16" job={requested} />));
    await declaration().click();
    const reason = page.getByLabelText('核定或补登记说明');
    await reason.fill('已核实未生产，请驳回本次误报');
    await userEvent.keyboard('{Enter}');
    await expect.element(page.getByRole('button', { name: '核定并登记完成' })).toBeDisabled();
    await expect.element(page.getByText('已勾选没有实际生产，只能驳回数量申请')).toBeVisible();
    expect(action).not.toHaveBeenCalled();

    await page.getByRole('button', { name: '驳回数量申请' }).click();
    await expect.poll(() => action.mock.calls.length).toBe(1);
    expect(submitted()).toMatchObject({ mode: 'REJECT', notActuallyProduced: 'on', reason: '已核实未生产，请驳回本次误报' });
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(375);
  });

  it('取消勾选后恢复核定，回车按核定提交且不带未生产声明', async () => {
    flushSync(() => root.render(<CompletionRegistrationForm admin today="2026-12-16" job={requested} />));
    await declaration().click();
    await declaration().click();
    await page.getByLabelText('核定或补登记说明').fill('逐箱核实 999 个');
    await userEvent.keyboard('{Enter}');
    await expect.poll(() => action.mock.calls.length).toBe(1);
    expect(submitted()).toMatchObject({ mode: 'APPROVE', quantity: '999' });
    expect(submitted()).not.toHaveProperty('notActuallyProduced');
  });

  it('提交失败后勾选状态与按钮保持一致', async () => {
    flushSync(() => root.render(<CompletionRegistrationForm admin today="2026-12-16" job={requested} />));
    await declaration().click();
    await page.getByLabelText('核定或补登记说明').fill('已核实未生产');
    await page.getByRole('button', { name: '驳回数量申请' }).click();
    await expect.element(page.getByText('测试回执')).toBeVisible();
    await expect.element(declaration()).toBeChecked();
    await expect.element(page.getByRole('button', { name: '核定并登记完成' })).toBeDisabled();
    await page.getByLabelText('核定或补登记说明').fill('再次核实未生产');
    await page.getByRole('button', { name: '驳回数量申请' }).click();
    await expect.poll(() => action.mock.calls.length).toBe(2);
    expect(submitted(1)).toMatchObject({ mode: 'REJECT', notActuallyProduced: 'on' });
  });

  it('历史核对中额外生产与没有实际生产只能选择一项', async () => {
    flushSync(() => root.render(<CompletionRegistrationForm admin today="2026-12-16"
      job={{ ...requested, historical: true, reviewRevision: 1, hasLaterProduction: true }} />));
    const additional = page.getByRole('checkbox', { name: /已核实这是额外实际生产/ });
    await additional.click();
    await expect.element(declaration()).toHaveAttribute('aria-disabled', 'true');
    await additional.click();
    await declaration().click();
    await expect.element(additional).toHaveAttribute('aria-disabled', 'true');
    await expect.element(page.getByRole('button', { name: '核定历史生产' })).toBeDisabled();
  });
});

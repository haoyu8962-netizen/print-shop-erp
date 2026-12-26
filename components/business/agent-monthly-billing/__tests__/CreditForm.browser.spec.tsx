import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { page } from 'vitest/browser';
import type { AgentMonthlyBillActionResult } from '@/actions/agent-monthly-bill.types';
import '@/app/globals.css';
import { CreateAgentMonthlyBillCreditForm } from '../AgentMonthlyBillForms';

vi.mock('@/actions/agent-monthly-bill', () => ({ generateAgentMonthlyBillsAction: vi.fn() }));

it('抵扣失败后额度用完，保留原输入并要求明确选择补收', async () => {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const submit = vi.fn(async (_state: AgentMonthlyBillActionResult | null, data: FormData): Promise<AgentMonthlyBillActionResult> => ({
    status: 'error', message: '请核对可抵扣金额',
    entry: { direction: 'CREDIT', reason: String(data.get('reason')), amount: String(data.get('amount')) },
  }));
  const render = (canCredit: boolean) => flushSync(() => root.render(
    <CreateAgentMonthlyBillCreditForm submitAction={submit} sourceItemId="item" resumeAction={vi.fn()} unfinishedCredits={[]}
      sourceAmount={canCredit ? '100.00' : '0.00'} initialIdempotencyKey={canCredit ? 'a' : 'b'} canCredit={canCredit} />,
  ));
  try {
    render(true);
    const credit = page.getByRole('radio', { name: /^抵扣/ });
    const extra = page.getByRole('radio', { name: /^补收/ });
    await expect.element(credit).toBeChecked();
    await page.getByLabelText(/^抵扣金额/).fill('35.00');
    await page.getByLabelText('原因').fill('多收运费');
    await page.getByRole('button', { name: '录入抵扣' }).click();
    await expect.element(page.getByRole('alert')).toHaveTextContent('请核对可抵扣金额');
    expect(submit.mock.calls[0][1].get('direction')).toBe('CREDIT');
    await expect.element(page.getByLabelText(/^抵扣金额/)).toHaveValue('35.00');
    await expect.element(page.getByLabelText('原因')).toHaveValue('多收运费');

    render(false);
    await expect.element(credit).toBeDisabled();
    await expect.element(extra).not.toBeChecked();
    await expect.element(page.getByLabelText('原因')).toHaveValue('多收运费');
    const form = host.querySelector('form')!;
    expect(new FormData(form).get('amount')).toBe('35.00');
    expect(form.checkValidity()).toBe(false);
    form.requestSubmit();
    expect(submit).toHaveBeenCalledTimes(1);
    await extra.click();
    expect(form.checkValidity()).toBe(true);
    expect(new FormData(form).get('direction')).toBe('SURCHARGE');
  } finally {
    flushSync(() => root.unmount());
    host.remove();
  }
});

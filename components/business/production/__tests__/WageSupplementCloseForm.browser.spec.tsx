import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import { commands, page, userEvent } from 'vitest/browser';
import { waitForStableLayout } from '@/tests/browser/wait-for-layout';
import { createRoot, type Root } from 'react-dom/client';
import { flushSync } from 'react-dom';
import '@/app/globals.css';

const mocked = vi.hoisted(() => ({ allocate: vi.fn(), close: vi.fn() }));
vi.mock('@/actions/production-dispatch', () => ({ allocateProductionWagesAction: mocked.allocate, closeProductionWageSupplementAction: mocked.close }));
import { WageSupplementCloseForm } from '../WageSupplementCloseForm';

let root: Root;
let host: HTMLDivElement;
beforeEach(() => {
  vi.resetAllMocks();
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(async () => { flushSync(() => root.unmount()); host.remove(); document.documentElement.classList.remove('dark'); await commands.setReducedMotion(false); });

const render = (expectedAmount: string | null = '7.50') => flushSync(() => root.render(<WageSupplementCloseForm supplementId="s1" revision={0} workerName="协作师傅" workDate="2026-12-04" commissionAmount="20.00" expectedAmount={expectedAmount} />));

// 待补发只允许 DUE → DISMISSED 一次且不可撤销：关闭前必须先在确认层核对后果。
it('requires an explicit confirmation before the irreversible close', async () => {
  mocked.close.mockResolvedValue({ ok: true, message: '待补工资已关闭' });
  render();
  await page.getByRole('button', { name: '据证关闭待补工资' }).click();
  await expect.element(page.getByRole('alertdialog')).not.toBeInTheDocument();
  expect(mocked.close).not.toHaveBeenCalled();
  await page.getByLabelText('核对依据').fill('已线下补付现金，有签收单');
  await page.getByRole('button', { name: '据证关闭待补工资' }).click();
  const dialog = page.getByRole('alertdialog');
  await expect.element(dialog).toBeVisible();
  await expect.element(dialog.getByText(/关闭后不可撤销/)).toBeVisible();
  await expect.element(dialog.getByText(/本条提成 \+¥ ?20\.00，抵扣保底后应补 ¥ ?7\.50/)).toBeVisible();
  await expect.element(dialog.getByText(/协作师傅 · 2026\/12\/04/)).toBeVisible();
  await expect.element(dialog.getByText(/已线下补付现金，有签收单/)).toBeVisible();
  await dialog.getByRole('button', { name: '取消' }).click();
  await expect.element(page.getByRole('alertdialog')).not.toBeInTheDocument();
  expect(mocked.close).not.toHaveBeenCalled();
  await page.getByRole('button', { name: '据证关闭待补工资' }).click();
  await page.getByRole('alertdialog').getByRole('button', { name: '确认关闭待补工资' }).click();
  await expect.element(page.getByRole('status')).toHaveTextContent('待补工资已关闭');
  expect(mocked.close).toHaveBeenCalledTimes(1);
  const form = mocked.close.mock.calls[0][1] as FormData;
  expect(Object.fromEntries(form.entries())).toEqual({ supplementId: 's1', revision: '0', reason: '已线下补付现金，有签收单' });
  await expect.element(page.getByRole('button', { name: '据证关闭待补工资' })).toBeDisabled();
});

it('keeps the evidence after a failed close so the admin can retry', async () => {
  mocked.close.mockResolvedValue({ ok: false, message: '待补发记录已变化，请刷新后核对' });
  render();
  await page.getByLabelText('核对依据').fill('已转账补付');
  await page.getByRole('button', { name: '据证关闭待补工资' }).click();
  await page.getByRole('alertdialog').getByRole('button', { name: '确认关闭待补工资' }).click();
  await expect.element(page.getByRole('status')).toHaveTextContent('待补发记录已变化');
  await expect.element(page.getByLabelText('核对依据')).toHaveValue('已转账补付');
  await expect.element(page.getByRole('button', { name: '据证关闭待补工资' })).toBeEnabled();
});

// 回车隐式提交不能绕过确认层：只打开确认，不调用关闭。
it('opens the confirmation instead of submitting when Enter is pressed in the evidence field', async () => {
  mocked.close.mockResolvedValue({ ok: true, message: '待补工资已关闭' });
  render(null);
  await page.getByLabelText('核对依据').fill('已线下补付');
  await userEvent.keyboard('{Enter}');
  const dialog = page.getByRole('alertdialog');
  await expect.element(dialog).toBeVisible();
  await expect.element(dialog.getByText(/抵扣保底后应补 待核定/)).toBeVisible();
  expect(mocked.close).not.toHaveBeenCalled();
  await dialog.getByRole('button', { name: '确认关闭待补工资' }).click();
  await expect.element(page.getByRole('status')).toHaveTextContent('待补工资已关闭');
  expect(mocked.close).toHaveBeenCalledTimes(1);
});

// ui-规范 §11.4：九视口明暗主题下不溢出、触控目标 ≥44px、axe 无违规；键盘可开关确认层并回到触发按钮；减少动效下同样可用。
for (const [width, height] of [[320, 568], [375, 667], [390, 844], [393, 852], [430, 932], [768, 1024], [1024, 768], [1280, 800], [1920, 1080]]) {
  for (const dark of [false, true]) {
    it(`stays usable and accessible at ${width}x${height} ${dark ? 'dark' : 'light'}`, async () => {
      await page.viewport(width, height);
      document.documentElement.classList.toggle('dark', dark);
      await commands.setReducedMotion(width === 320);
      flushSync(() => root.render(<main data-testid="admin-shell-fixture"><WageSupplementCloseForm supplementId="s1" revision={0} workerName="一位名字很长的协作师傅（夜班）" workDate="2026-12-04" commissionAmount="1234567.89" expectedAmount="1234567.89" /></main>));
      await waitForStableLayout();
      expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);
      for (const control of host.querySelectorAll('button, input:not([type="hidden"])')) expect(control.getBoundingClientRect().height).toBeGreaterThanOrEqual(44);
      expect(await commands.checkShellAccessibility()).toEqual([]);
      await page.getByLabelText('核对依据').fill('已线下补付现金，签收单编号 2026-1204-0001，附件已留存');
      await userEvent.tab();
      expect(document.activeElement?.textContent).toBe('据证关闭待补工资');
      await userEvent.keyboard('{Enter}');
      const dialog = page.getByRole('alertdialog');
      await expect.element(dialog).toBeVisible();
      await waitForStableLayout();
      const box = document.querySelector('[role="alertdialog"]')!.getBoundingClientRect();
      expect(box.left).toBeGreaterThanOrEqual(0); expect(box.right).toBeLessThanOrEqual(width);
      expect(box.top).toBeGreaterThanOrEqual(0); expect(box.bottom).toBeLessThanOrEqual(height);
      expect(await commands.checkShellAccessibility('[role="alertdialog"]')).toEqual([]);
      await page.screenshot({ path: `__screenshots__/wage-supplement-confirm-${width}x${height}-${dark ? 'dark' : 'light'}.png` });
      await userEvent.keyboard('{Escape}');
      await expect.element(dialog).not.toBeInTheDocument();
      await expect.poll(() => document.activeElement?.textContent).toBe('据证关闭待补工资');
      expect(mocked.close).not.toHaveBeenCalled();
      await page.screenshot({ path: `__screenshots__/wage-supplement-close-${width}x${height}-${dark ? 'dark' : 'light'}.png` });
    });
  }
}

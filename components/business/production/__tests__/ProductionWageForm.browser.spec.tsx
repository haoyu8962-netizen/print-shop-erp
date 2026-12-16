import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import { commands, page, userEvent } from 'vitest/browser';
import { waitForStableLayout } from '@/tests/browser/wait-for-layout';
import { createRoot, type Root } from 'react-dom/client';
import { flushSync } from 'react-dom';
import '@/app/globals.css';

const mocked = vi.hoisted(() => ({ allocate: vi.fn(), close: vi.fn() }));
vi.mock('@/actions/production-dispatch', () => ({ allocateProductionWagesAction: mocked.allocate, closeProductionWageSupplementAction: mocked.close }));
import { ProductionWageForm } from '../ProductionWageForm';

let root: Root;
let host: HTMLDivElement;
beforeEach(() => {
  vi.resetAllMocks();
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(async () => { flushSync(() => root.unmount()); host.remove(); document.documentElement.classList.remove('dark'); await commands.setReducedMotion(false); });

// 业主 2026-12-04 规则 4：已锁定日结的师傅只能在已结算基线上增加，增加部分记为待补发。
it('locks settled workers to their baseline and submits the expected settled amount', async () => {
  mocked.allocate.mockResolvedValue({ ok: true, message: '提成已登记' });
  flushSync(() => root.render(<ProductionWageForm jobId="job" owner={{ id: 'owner', name: '生产师傅' }}
    wages={[{ workerId: 'owner', name: '生产师傅', amount: '200.00', revision: 0 }, { workerId: 'helper', name: '协作师傅', amount: '20.00', revision: 0 }]}
    workers={[{ id: 'helper', name: '协作师傅' }]} lockedWorkerIds={['owner', 'helper']} settledBaselines={{ owner: '200.00', helper: '20.00' }} />));
  const ownerInput = page.getByLabelText('生产师傅最终提成（元）');
  const helperInput = page.getByLabelText('协作师傅最终提成（元）');
  // 业主 2026-12-04 规则 4 选项 A：生产师傅本人同样只能在已结算基线上增加。
  await expect.element(ownerInput).not.toHaveAttribute('readonly');
  await expect.element(ownerInput).toHaveAttribute('min', '200.00');
  await expect.element(helperInput).toHaveAttribute('min', '20.00');
  await expect.element(ownerInput).toHaveAccessibleDescription(/该日工资已结算 ¥ ?200\.00，只能增加，增加部分记为待补发/);
  await expect.element(helperInput).toHaveAccessibleDescription(/该日工资已结算 ¥ ?20\.00，只能增加，增加部分记为待补发/);
  await expect.element(page.getByRole('button', { name: '移除协作师傅' })).not.toBeInTheDocument();
  await helperInput.fill('50.00');
  await page.getByLabelText('金额依据').fill('补登协作');
  await page.getByRole('button', { name: '核对提成', exact: true }).click();
  await expect.element(page.getByText(/待补发 \+/)).toBeVisible();
  await page.getByRole('button', { name: '登记提成', exact: true }).click();
  await expect.element(page.getByRole('status')).toHaveTextContent('提成已登记');
  const form = mocked.allocate.mock.calls[0][1] as FormData;
  const payload = JSON.parse(String(form.get('payload')));
  expect(payload.allocations).toEqual([
    { workerId: 'owner', amount: '200.00', expectedRevision: 0, expectedSettledAmount: '200.00' },
    { workerId: 'helper', amount: '50.00', expectedRevision: 0, expectedSettledAmount: '20.00' },
  ]);
});

it('treats a newly selected locked collaborator as settled at zero', async () => {
  flushSync(() => root.render(<ProductionWageForm jobId="job" owner={{ id: 'owner', name: '生产师傅' }}
    wages={[{ workerId: 'owner', name: '生产师傅', amount: '200.00', revision: 0 }]}
    workers={[{ id: 'helper', name: '协作师傅' }]} lockedWorkerIds={['owner', 'helper']} settledBaselines={{ owner: '200.00' }} />));
  await page.getByRole('button', { name: '添加协作师傅提成' }).click();
  await page.getByRole('combobox', { name: '参与师傅 2' }).selectOptions('helper');
  await expect.element(page.getByLabelText('协作师傅最终提成（元）')).toHaveAttribute('min', '0.00');
  await expect.element(page.getByText(/该日工资已结算 ¥ 0\.00/)).toBeVisible();
});

// 规则 4 复核：负责人在已结算日补登记时没有工资行，表单仍须带上负责人，否则服务端整单拒绝。
it('keeps the owner row when only a collaborator has a wage row', async () => {
  mocked.allocate.mockResolvedValue({ ok: true, message: '提成已登记' });
  flushSync(() => root.render(<ProductionWageForm jobId="job" owner={{ id: 'owner', name: '生产师傅' }}
    wages={[{ workerId: 'helper', name: '协作师傅', amount: '20.00', revision: 0 }]}
    workers={[{ id: 'helper', name: '协作师傅' }]} lockedWorkerIds={['owner']} settledBaselines={{ owner: '60.00' }} />));
  await expect.element(page.getByLabelText('生产师傅最终提成（元）')).toHaveValue(60);
  await page.getByLabelText('金额依据').fill('补登协作');
  await page.getByRole('button', { name: '核对提成', exact: true }).click();
  await page.getByRole('button', { name: '登记提成', exact: true }).click();
  await expect.element(page.getByRole('status')).toHaveTextContent('提成已登记');
  const payload = JSON.parse(String((mocked.allocate.mock.calls[0][1] as FormData).get('payload')));
  expect(payload.allocations).toEqual([
    { workerId: 'owner', amount: '60.00', expectedRevision: -1, expectedSettledAmount: '60.00' },
    { workerId: 'helper', amount: '20.00', expectedRevision: 0, expectedSettledAmount: null },
  ]);
});

// 业主 2026-12-04 规则 4 选项 A：生产师傅本人上调同样记待补发，提交时带已结算基线。
it('lets the production worker raise their own settled amount as a pending supplement', async () => {
  mocked.allocate.mockResolvedValue({ ok: true, message: '提成已登记' });
  flushSync(() => root.render(<ProductionWageForm jobId="job" owner={{ id: 'owner', name: '生产师傅' }}
    wages={[{ workerId: 'owner', name: '生产师傅', amount: '200.00', revision: 0 }]}
    workers={[]} lockedWorkerIds={['owner']} settledBaselines={{ owner: '200.00' }} />));
  await page.getByLabelText('生产师傅最终提成（元）').fill('230.00');
  await page.getByLabelText('金额依据').fill('核实本人产量');
  await page.getByRole('button', { name: '核对提成', exact: true }).click();
  await expect.element(page.getByText(/生产师傅：已结算 ¥ 200\.00 → ¥ 230\.00（待补发 \+/)).toBeVisible();
  await page.getByRole('button', { name: '登记提成', exact: true }).click();
  await expect.element(page.getByRole('status')).toHaveTextContent('提成已登记');
  const payload = JSON.parse(String((mocked.allocate.mock.calls[0][1] as FormData).get('payload')));
  expect(payload.allocations).toEqual([{ workerId: 'owner', amount: '230.00', expectedRevision: 0, expectedSettledAmount: '200.00' }]);
});

// 误选已锁定日结的协作师傅后，本次新增、尚未提交的行仍可改选或移除。
it('keeps a newly added locked collaborator row re-selectable and removable', async () => {
  mocked.allocate.mockResolvedValue({ ok: true, message: '提成已登记' });
  flushSync(() => root.render(<ProductionWageForm jobId="job" owner={{ id: 'owner', name: '生产师傅' }}
    wages={[{ workerId: 'owner', name: '生产师傅', amount: '200.00', revision: 0 }]}
    workers={[{ id: 'helper', name: '协作师傅' }, { id: 'other', name: '另一位师傅' }]} lockedWorkerIds={['helper']} settledBaselines={{}} />));
  await page.getByRole('button', { name: '添加协作师傅提成' }).click();
  const select = page.getByRole('combobox', { name: '参与师傅 2' });
  await select.selectOptions('helper');
  await expect.element(page.getByText('只能增加，增加部分记为待补发')).toBeVisible();
  await expect.element(page.getByLabelText('协作师傅最终提成（元）')).toHaveAttribute('min', '0.00');
  await expect.element(select).toBeVisible();
  await select.selectOptions('other');
  await expect.element(page.getByLabelText('另一位师傅最终提成（元）')).toHaveAttribute('min', '0');
  await expect.element(page.getByText('只能增加，增加部分记为待补发')).not.toBeInTheDocument();
  await select.selectOptions('helper');
  await page.getByRole('button', { name: '移除协作师傅' }).click();
  await expect.element(page.getByRole('combobox', { name: '参与师傅 2' })).not.toBeInTheDocument();
  await page.getByLabelText('金额依据').fill('只登记本人');
  await page.getByRole('button', { name: '核对提成', exact: true }).click();
  await page.getByRole('button', { name: '登记提成', exact: true }).click();
  const payload = JSON.parse(String((mocked.allocate.mock.calls[0][1] as FormData).get('payload')));
  expect(payload.allocations).toEqual([{ workerId: 'owner', amount: '200.00', expectedRevision: 0, expectedSettledAmount: null }]);
});

const correctedForm = () => <ProductionWageForm jobId="job" owner={{ id: 'owner', name: '生产师傅' }}
  wages={[{ workerId: 'owner', name: '生产师傅', amount: '180.00', revision: 2 }, { workerId: 'helper', name: '已撤销师傅', amount: '0', revision: 1, corrected: true }]}
  workers={[{ id: 'helper', name: '已撤销师傅' }]} />;
async function submitAllocations() {
  await page.getByLabelText('金额依据').fill('核对本次提成');
  await page.getByRole('button', { name: '核对提成', exact: true }).click();
  const review = host.querySelector('[aria-label="核对提成金额"]')!.textContent;
  await page.getByRole('button', { name: '登记提成', exact: true }).click();
  await expect.element(page.getByRole('status')).toHaveTextContent('提成已登记');
  return { review, allocations: JSON.parse(String((mocked.allocate.mock.calls[0][1] as FormData).get('payload'))).allocations };
}

it('已更正为未实际生产的人员默认不提交，核对页说明未参加', async () => {
  mocked.allocate.mockResolvedValue({ ok: true, message: '提成已登记' });
  flushSync(() => root.render(correctedForm()));
  await expect.element(page.getByLabelText('已撤销师傅最终提成（元）')).not.toBeInTheDocument();
  await expect.element(page.getByRole('checkbox', { name: /已撤销师傅 重新参加/ })).not.toBeChecked();
  const result = await submitAllocations();
  expect(result.review).toContain('已撤销师傅：未参加本次生产，不登记提成');
  expect(result.allocations).toEqual([{ workerId: 'owner', amount: '180.00', expectedRevision: 2, expectedSettledAmount: null }]);
});

it('勾选确认重新参加后才可填写提成，并随请求提交确认；取消勾选即恢复不提交', async () => {
  mocked.allocate.mockResolvedValue({ ok: true, message: '提成已登记' });
  flushSync(() => root.render(correctedForm()));
  const rejoin = page.getByRole('checkbox', { name: /已撤销师傅 重新参加/ });
  await rejoin.click();
  await page.getByLabelText('已撤销师傅最终提成（元）').fill('20.00');
  await rejoin.click();
  await expect.element(page.getByLabelText('已撤销师傅最终提成（元）')).not.toBeInTheDocument();
  (rejoin.element() as HTMLElement).focus();
  await userEvent.keyboard(' ');
  const result = await submitAllocations();
  expect(result.review).toContain('确认重新参加');
  expect(result.allocations).toEqual([
    { workerId: 'owner', amount: '180.00', expectedRevision: 2, expectedSettledAmount: null },
    { workerId: 'helper', amount: '20.00', expectedRevision: 1, expectedSettledAmount: null, rejoined: true },
  ]);
});

for (const width of [320, 375, 768, 1280]) it(`更正人员行在 ${width} 宽度下不溢出且触控目标足够`, async () => {
  await page.viewport(width, 800);
  flushSync(() => root.render(<main data-testid="admin-shell-fixture">{correctedForm()}</main>));
  await page.getByRole('checkbox', { name: /已撤销师傅 重新参加/ }).click();
  await waitForStableLayout();
  expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);
  for (const control of host.querySelectorAll('button, input:not([type="hidden"]):not([aria-hidden="true"]), [role="checkbox"]')) expect(control.getBoundingClientRect().height).toBeGreaterThanOrEqual(44);
  expect(await commands.checkShellAccessibility()).toEqual([]);
});

// ui-规范 §11.4：本人与协作者锁定行、新增可移除行和核对页在九视口明暗主题下不溢出、触控目标 ≥44px、axe 无违规，键盘可完成核对。
for (const [width, height] of [[320, 568], [375, 667], [390, 844], [393, 852], [430, 932], [768, 1024], [1024, 768], [1280, 800], [1920, 1080]]) {
  for (const dark of [false, true]) {
    it(`locked rows stay usable and accessible at ${width}x${height} ${dark ? 'dark' : 'light'}`, async () => {
      await page.viewport(width, height);
      document.documentElement.classList.toggle('dark', dark);
      await commands.setReducedMotion(width === 320);
      flushSync(() => root.render(<main data-testid="admin-shell-fixture"><ProductionWageForm jobId="job" owner={{ id: 'owner', name: '生产师傅本人（白班）' }}
        wages={[{ workerId: 'owner', name: '生产师傅本人（白班）', amount: '1234567.89', revision: 0 }, { workerId: 'helper', name: '一位名字很长的协作师傅（夜班）', amount: '20.00', revision: 0 }]}
        workers={[{ id: 'helper', name: '一位名字很长的协作师傅（夜班）' }, { id: 'other', name: '另一位师傅' }]} lockedWorkerIds={['owner', 'helper', 'other']} settledBaselines={{ owner: '1234567.89', helper: '20.00' }} /></main>));
      await page.getByRole('button', { name: '添加协作师傅提成' }).click();
      await page.getByRole('combobox', { name: '参与师傅 3' }).selectOptions('other');
      await waitForStableLayout();
      expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);
      for (const control of host.querySelectorAll('button, input:not([type="hidden"]), select')) expect(control.getBoundingClientRect().height).toBeGreaterThanOrEqual(44);
      expect(await commands.checkShellAccessibility()).toEqual([]);
      await page.getByLabelText('生产师傅本人（白班）最终提成（元）').fill('1234600.00');
      await page.getByLabelText('另一位师傅最终提成（元）').fill('15.00');
      await page.getByLabelText('金额依据').fill('核实本人与协作师傅当天产量');
      await userEvent.keyboard('{Enter}');
      await expect.element(page.getByRole('region', { name: '核对提成金额' })).toBeVisible();
      await waitForStableLayout();
      expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);
      expect(await commands.checkShellAccessibility()).toEqual([]);
      expect(mocked.allocate).not.toHaveBeenCalled();
      await page.screenshot({ path: `__screenshots__/production-wage-form-${width}x${height}-${dark ? 'dark' : 'light'}.png` });
    });
  }
}

import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import { page } from 'vitest/browser';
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
afterEach(() => { flushSync(() => root.unmount()); host.remove(); });

// 业主 2026-12-04 规则 4：已锁定日结的师傅只能在已结算基线上增加，增加部分记为待补发。
it('locks settled workers to their baseline and submits the expected settled amount', async () => {
  mocked.allocate.mockResolvedValue({ ok: true, message: '提成已登记' });
  flushSync(() => root.render(<ProductionWageForm jobId="job" owner={{ id: 'owner', name: '生产师傅' }}
    wages={[{ workerId: 'owner', name: '生产师傅', amount: '200.00', revision: 0 }, { workerId: 'helper', name: '协作师傅', amount: '20.00', revision: 0 }]}
    workers={[{ id: 'helper', name: '协作师傅' }]} lockedWorkerIds={['owner', 'helper']} settledBaselines={{ owner: '200.00', helper: '20.00' }} />));
  const ownerInput = page.getByLabelText('生产师傅最终提成（元）');
  const helperInput = page.getByLabelText('协作师傅最终提成（元）');
  await expect.element(ownerInput).toHaveAttribute('readonly');
  await expect.element(helperInput).toHaveAttribute('min', '20.00');
  await expect.element(page.getByText('只能增加，增加部分记为待补发')).toBeVisible();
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

import { flushSync } from 'react-dom';
import { createRoot, type Root } from 'react-dom/client';
import { commands, page } from 'vitest/browser';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import '@/app/globals.css';

const actions = vi.hoisted(() => ({ save: vi.fn(), remove: vi.fn(), plate: vi.fn(), removePlate: vi.fn() }));
vi.mock('@/actions/order', () => ({
  saveOrderManualChargeAction: actions.save,
  deleteOrderManualChargeAction: actions.remove,
  saveOrderPlateDetailAction: actions.plate,
  deleteOrderPlateDetailAction: actions.removePlate,
}));
vi.mock('@/components/ui-business', async () => ({
  ...await import('@/components/ui-business/ConfirmActionDialog'),
  ...await import('@/components/ui-business/ActionNotice'),
  ...await import('@/components/ui-business/MetaList'),
  ...await import('@/components/ui-business/useRecoverableActionState'),
}));
import { OrderCommercialDetailsManager } from '../OrderCommercialDetailsManager';

const CHARGE = {
  id: 'charge-1', status: 'FINAL', description: '礼盒加固', amount: '30.00', overrideReason: '客户要求加固',
  approvalReference: null as string | null, category: { code: 'OTHER_PACKAGING_FEE', name: '其他包装费' },
  finalizedBy: null, finalizedAt: null,
};
const PLATE = {
  id: 'plate-1', sequence: 1, name: '正面版', plateGroupId: null, specification: null, quantity: 1,
  unitPrice: '10.00', amount: '10.00', remark: '原备注', isActive: true,
};
let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.resetAllMocks();
  host = document.createElement('div');
  host.className = 'admin-viewport mx-auto max-w-[880px] bg-background p-4 text-foreground';
  host.dataset.testid = 'fee-draft';
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => { flushSync(() => root.unmount()); host.remove(); document.documentElement.classList.remove('dark'); });

/** 以新的已保存内容重新渲染，等同于其他费用操作成功后页面收到的更新。 */
function render(priceRevision: number, charge: Partial<typeof CHARGE> = {}, plate: Partial<typeof PLATE> = {}) {
  flushSync(() => root.render(
    <OrderCommercialDetailsManager orderId="order-1" priceRevision={priceRevision} allowPlateDetailMaintenance
      manualCharges={[{ ...CHARGE, ...charge }]}
      items={[{ id: 'item-1', sequence: 1, fig: 1, name: '测试款', independentPlateEligible: true, plateDetails: [{ ...PLATE, ...plate }] }]} />,
  ));
}
const row = (text: string) => page.getByRole('group').filter({ hasText: text }).first();
const field = (text: string, name: string) => row(text).getByRole('textbox', { name, exact: true });
const button = (text: string, name: string) => row(text).getByRole('button', { name, exact: true });

it('没有改动的费用行随最新内容更新，只改说明时提交最新金额', async () => {
  actions.save.mockResolvedValue({ status: 'error', message: '请核对费用金额' });
  render(7);
  render(8, { amount: '55.00', overrideReason: '重新核定加固费用' }, { unitPrice: '18.00', amount: '18.00' });

  await expect.element(field('其他包装费', '整单费用金额')).toHaveValue('55.00');
  await expect.element(field('制版明细 #1', '单价（元）')).toHaveValue('18.00');
  await field('其他包装费', '收费说明').fill('礼盒加固与护角');
  await button('其他包装费', '保存修改').click();

  await vi.waitFor(() => expect(actions.save).toHaveBeenCalledTimes(1));
  expect(actions.save.mock.calls[0][1]).toMatchObject({
    expectedPriceRevision: 8, description: '礼盒加固与护角', amount: '55.00', reason: '重新核定加固费用',
  });
  await expect.element(field('其他包装费', '收费说明')).toHaveValue('礼盒加固与护角');
});

it('填写期间费用更新时须先核对，保留修改后未改字段采用最新内容', async () => {
  actions.save.mockResolvedValue({ status: 'error', message: '请核对费用金额' });
  render(7);
  await field('其他包装费', '收费说明').fill('我的说明');
  await field('其他包装费', '移除原因').fill('客户取消');
  render(8, { amount: '55.00' });

  const notice = row('其他包装费').getByRole('status');
  await expect.element(notice).toHaveTextContent('工单费用已更新，请核对后再保存');
  await expect.element(notice).toHaveTextContent('最新内容：金额 55.00 元');
  await expect.element(field('其他包装费', '收费说明')).toHaveValue('我的说明');
  await expect.element(button('其他包装费', '保存修改')).toBeDisabled();
  await expect.element(button('其他包装费', '移除并保留历史')).toBeDisabled();

  await button('其他包装费', '保留我的修改').click();
  await expect.element(notice).not.toBeInTheDocument();
  await expect.element(field('其他包装费', '整单费用金额')).toHaveValue('55.00');
  await expect.element(field('其他包装费', '移除原因')).toHaveValue('客户取消');
  await button('其他包装费', '保存修改').click();
  await vi.waitFor(() => expect(actions.save).toHaveBeenCalledTimes(1));
  expect(actions.save.mock.calls[0][1]).toMatchObject({ expectedPriceRevision: 8, description: '我的说明', amount: '55.00' });
});

it('双方都改了金额时保留输入并显示最新金额，也可改用最新内容', async () => {
  render(7);
  await field('其他包装费', '整单费用金额').fill('40');
  render(8, { amount: '55.00' });
  await expect.element(row('其他包装费').getByRole('status')).toHaveTextContent('金额 55.00 元');
  await expect.element(field('其他包装费', '整单费用金额')).toHaveValue('40');

  await button('其他包装费', '改用最新内容').click();
  await expect.element(field('其他包装费', '整单费用金额')).toHaveValue('55.00');
  await expect.element(button('其他包装费', '保存修改')).toBeEnabled();
});

it('制版明细同样先核对最新内容，再按最新价格版本提交', async () => {
  actions.plate.mockResolvedValue({ status: 'error', message: '请核对制版单价' });
  render(7);
  await field('制版明细 #1', '备注').fill('我的备注');
  render(8, {}, { unitPrice: '18.00', amount: '18.00' });

  await expect.element(row('制版明细 #1').getByRole('status')).toHaveTextContent('最新内容：单价 18.00 元');
  await expect.element(button('制版明细 #1', '保存制版修改')).toBeDisabled();
  await button('制版明细 #1', '保留我的修改').click();
  await button('制版明细 #1', '保存制版修改').click();
  await vi.waitFor(() => expect(actions.plate).toHaveBeenCalledTimes(1));
  expect(actions.plate.mock.calls[0][1]).toMatchObject({ expectedPriceRevision: 8, unitPrice: '18.00', remark: '我的备注' });
});

it('新增费用的输入在其他费用更新后仍然保留，核对后可继续添加', async () => {
  render(7);
  for (const details of host.querySelectorAll('details')) details.open = true;
  await field('添加费用', '收费说明').fill('还没保存的费用');
  render(8, { amount: '55.00' });

  await expect.element(field('添加费用', '收费说明')).toHaveValue('还没保存的费用');
  await expect.element(row('添加费用').getByRole('status')).toHaveTextContent('工单费用已更新');
  await button('添加费用', '保留我的修改').click();
  await expect.element(row('添加费用').getByRole('status')).not.toBeInTheDocument();
  await expect.element(field('添加费用', '收费说明')).toHaveValue('还没保存的费用');
});

it('保存成功后不再提示费用已更新，费用行显示保存后的内容', async () => {
  actions.save.mockResolvedValue({ status: 'success', entityId: 'charge-1', priceRevision: 8, totalAmount: '248.30' });
  render(7);
  await field('其他包装费', '整单费用金额').fill('60');
  await button('其他包装费', '保存修改').click();
  await expect.element(row('其他包装费').getByRole('status')).toHaveTextContent('已保存，工单总额更新为 248.30 元');
  render(8, { amount: '60.00' });
  await expect.element(field('其他包装费', '整单费用金额')).toHaveValue('60.00');
  await expect.element(row('其他包装费').getByRole('status')).toHaveTextContent('已保存');
  render(9, { amount: '70.00' });
  await expect.element(row('其他包装费').getByRole('status')).not.toBeInTheDocument();
});

it('移除后显示本次填写的移除原因', async () => {
  render(7);
  render(8, { status: 'WAIVED', amount: '0.00', overrideReason: '客户取消加固' });
  await expect.element(page.getByRole('definition').nth(1)).toHaveTextContent('客户取消加固');
});

for (const [width, height] of [[375, 667], [1280, 800]]) {
  for (const theme of ['light', 'dark']) {
    it(`${width}×${height} ${theme}：费用更新提示不溢出且可操作`, async () => {
      await page.viewport(width, height);
      document.documentElement.classList.toggle('dark', theme === 'dark');
      render(7);
      await field('其他包装费', '收费说明').fill('我的说明');
      render(8, { amount: '55.00', overrideReason: '重新核定加固费用'.repeat(20) });
      await expect.element(row('其他包装费').getByRole('status')).toBeVisible();
      expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);
      for (const name of ['保留我的修改', '改用最新内容']) {
        const rect = button('其他包装费', name).element().getBoundingClientRect();
        expect(rect.height).toBeGreaterThanOrEqual(44);
        expect(rect.right).toBeLessThanOrEqual(width);
      }
      expect(await commands.checkShellAccessibility('[data-testid="fee-draft"]')).toEqual([]);
      if (theme === 'light') await page.screenshot({ path: `__screenshots__/fee-draft-${width}.png` });
    });
  }
}

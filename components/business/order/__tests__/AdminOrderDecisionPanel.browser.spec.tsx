import { flushSync } from 'react-dom';
import { createRoot, type Root } from 'react-dom/client';
import type { ComponentProps } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { page } from 'vitest/browser';
import { OrderStatus } from '@/generated/prisma/enums';
import type { AdminOrderWorkspaceRow } from '@/lib/order/admin-workspace';
import type { CancellationSettlementPreview } from '@/lib/order/change-request';
import '@/app/globals.css';
import { Button } from '@/components/ui/button';

const actions = vi.hoisted(() => ({
  confirm: vi.fn(), release: vi.fn(), settle: vi.fn(), hold: vi.fn(), resume: vi.fn(), reject: vi.fn(),
  preview: vi.fn(), review: vi.fn(), refresh: vi.fn(),
}));
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: actions.refresh }) }));
vi.mock('next/link', () => ({
  __esModule: true,
  default: ({ prefetch, ...props }: ComponentProps<'a'> & { prefetch?: boolean }) => {
    void prefetch;
    return <a {...props} />;
  },
}));
vi.mock('@/actions/admin-order-workflow', () => ({
  confirmFactoryOrderAction: actions.confirm, releaseFactoryOrderAction: actions.release,
  settleFactoryOrderAction: actions.settle, holdFactoryOrderAction: actions.hold,
  resumeFactoryOrderAction: actions.resume, rejectFactoryOrderAction: actions.reject,
  runAdminOrderBatchAction: vi.fn(),
}));
vi.mock('@/actions/order', () => ({
  previewOrderCancellationSettlementAction: actions.preview,
  reviewOrderChangeRequestAction: actions.review,
  previewOrderChangeRequestPricingAction: vi.fn(),
}));
vi.mock('@/generated/prisma/client', async () => ({
  ...await import('@/generated/prisma/enums'), Prisma: { Decimal: (await import('decimal.js')).default },
}));
vi.mock('@/lib/db', () => ({ db: {} }));
vi.mock('@/components/business/order/AdminOrderInlineOperations', () => ({
  AdminOrderInlineOperations: ({ order, onCompleted }: {
    order: AdminOrderWorkspaceRow;
    onCompleted?: (message: string) => void;
  }) => order.inlineOperations ? <Button type="button" onClick={() => onCompleted?.(order.inlineOperations?.pricing ? '核价已确认' : '工单已发货')}>完成内联操作</Button> : null,
}));

import { AdminOrderDecisionPanel } from '../AdminOrderDecisionPanel';

let host: HTMLDivElement;
let root: Root;
const reference: CancellationSettlementPreview = {
  priceRevision: 3, quoteToken: `order-change-approval-v1:${'a'.repeat(64)}`,
  referenceSettleFee: '100.00', calculation: 'CURRENT_PUBLISHED_ENGINE_V1',
  components: { itemProcessing: '100.00', bagging: '0.00', carton: '0.00', preservedManualCharges: '0.00', shipping: '0.00' },
  allocation: [{ orderItemId: 'item-1', producedQty: 100 }], allocationBasis: 'RECORDED',
  priceVersions: { processing: null, logistics: null },
};

beforeEach(async () => {
  vi.clearAllMocks();
  await page.viewport(1280, 900);
  document.documentElement.lang = 'zh-CN';
  host = document.createElement('div');
  host.className = 'admin-viewport p-5';
  document.body.append(host);
  root = createRoot(host);
  for (const action of [actions.confirm, actions.release, actions.settle, actions.hold, actions.resume, actions.reject]) {
    action.mockResolvedValue({ status: 'success', orderId: 'order-1' });
  }
  actions.preview.mockResolvedValue({ status: 'success', preview: reference });
  actions.review.mockResolvedValue({ status: 'success', requestStatus: 'CANCELLED', orderId: 'order-1' });
});
afterEach(() => {
  flushSync(() => root.unmount());
  host.remove();
});

function renderOrder(order = cancellationOrder(), compact = true) {
  flushSync(() => root.render(<AdminOrderDecisionPanel order={order} compact={compact} />));
}
async function prepareCancellation() {
  renderOrder();
  await page.getByRole('button', { name: '批准取消', exact: true }).click();
  await page.getByRole('spinbutton', { name: '已产数量', exact: true }).fill('100');
  await page.getByRole('button', { name: '计算参考价', exact: true }).click();
  await expect.element(page.getByRole('textbox', { name: '最终结算金额', exact: true })).toHaveValue('100.00');
}

describe('admin order decisions require review before mutation', () => {
  it('cancellation cannot submit without a quantity preview, explicit amount and adjustment reason', async () => {
    renderOrder();
    await page.getByRole('button', { name: '批准取消', exact: true }).click();
    const submit = page.getByRole('button', { name: '确认取消并结算工单', exact: true });
    await expect.element(submit).toBeDisabled();
    await page.getByRole('spinbutton', { name: '已产数量' }).fill('100');
    await expect.element(submit).toBeDisabled();
    expect(actions.review).not.toHaveBeenCalled();
    await page.getByRole('button', { name: '计算参考价' }).click();
    const amount = page.getByRole('textbox', { name: '最终结算金额', exact: true });
    await expect.element(amount).toHaveValue('100.00');
    await amount.fill('');
    await expect.element(submit).toBeDisabled();
    await amount.fill('120.00');
    await expect.element(submit).toBeDisabled();
    await page.getByRole('textbox', { name: '结算调整原因' }).fill('客户确认的人工调整');
    await expect.element(submit).toBeEnabled();
    await submit.click();
    const dialog = page.getByRole('alertdialog');
    await expect.element(dialog).toBeVisible();
    await expect.element(dialog.getByText('核实已产数量 100 个，最终结算金额 ¥ 120.00。', { exact: true })).toBeVisible();
    expect(actions.review).not.toHaveBeenCalled();
    // 危险裁决：确认层确认按钮走 danger 配色，关闭按钮写清后果而不是「取消」（§8.2）。
    expect(dialog.getByRole('button', { name: '确认取消并结算工单', exact: true }).element().className).toContain('text-destructive');
    await expect.element(dialog.getByRole('button', { name: '取消', exact: true })).not.toBeInTheDocument();
    await dialog.getByRole('button', { name: '保留工单', exact: true }).click();
    await expect.element(page.getByRole('alertdialog')).not.toBeInTheDocument();
    expect(actions.review).not.toHaveBeenCalled();
    await submit.click();
    await page.getByRole('alertdialog').getByRole('button', { name: '确认取消并结算工单', exact: true }).click();
    await expect.poll(() => actions.review.mock.calls.length).toBe(1);
    expect(actions.review).toHaveBeenCalledWith(null, expect.objectContaining({
      requestId: 'cancel-request-1', decision: 'APPROVE', producedQty: 100,
      settleFee: '120.00', settleFeeAdjustmentReason: '客户确认的人工调整',
      expectedPriceRevision: reference.priceRevision, expectedQuoteToken: reference.quoteToken,
    }));
  });

  it('changing quantity clears its old preview even when changed back, and a failed preview stays blocked', async () => {
    await prepareCancellation();
    const quantity = page.getByRole('spinbutton', { name: '已产数量' });
    const amount = page.getByRole('textbox', { name: '最终结算金额', exact: true });
    await quantity.fill('200');
    await expect.element(amount).toHaveValue('');
    await expect.element(amount).toBeDisabled();
    await quantity.fill('100');
    await expect.element(page.getByRole('button', { name: '确认取消并结算工单', exact: true })).toBeDisabled();
    actions.preview.mockResolvedValue({ status: 'error', message: '当前价格缺少规则' });
    await page.getByRole('button', { name: '计算参考价' }).click();
    await expect.element(page.getByRole('alert')).toHaveTextContent('当前价格缺少规则');
    await expect.element(page.getByRole('button', { name: '确认取消并结算工单', exact: true })).toBeDisabled();
    expect(actions.review).not.toHaveBeenCalled();
  });

  it('a refreshed order version discards the previous cancellation draft and preview', async () => {
    await prepareCancellation();
    const updated = cancellationOrder();
    updated.revision += 1;
    renderOrder(updated);
    await page.getByRole('button', { name: '批准取消', exact: true }).click();
    await expect.element(page.getByRole('spinbutton', { name: '已产数量' })).toHaveValue(null);
    await expect.element(page.getByRole('textbox', { name: '最终结算金额', exact: true })).toHaveValue('');
    await expect.element(page.getByRole('button', { name: '确认取消并结算工单', exact: true })).toBeDisabled();
  });

  it('locks preview inputs while pending and ignores a response from an earlier order version', async () => {
    let finish!: (result: { status: 'success'; preview: CancellationSettlementPreview }) => void;
    actions.preview.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    renderOrder();
    await page.getByRole('button', { name: '批准取消', exact: true }).click();
    await page.getByRole('spinbutton', { name: '已产数量' }).fill('100');
    await page.getByRole('button', { name: '计算参考价', exact: true }).click();
    await expect.element(page.getByRole('spinbutton', { name: '已产数量' })).toBeDisabled();
    await expect.element(page.getByRole('button', { name: '计算参考价', exact: true })).toBeDisabled();
    await expect.element(page.getByRole('textbox', { name: '裁决说明' })).toBeDisabled();
    await expect.element(page.getByRole('button', { name: '正在提交…', exact: true })).toBeDisabled();

    const updated = cancellationOrder();
    updated.workOrderVersion += 1;
    renderOrder(updated);
    await page.getByRole('button', { name: '批准取消', exact: true }).click();
    await page.getByRole('spinbutton', { name: '已产数量' }).fill('200');
    finish({ status: 'success', preview: reference });
    await expect.element(page.getByRole('spinbutton', { name: '已产数量' })).toHaveValue(200);
    await expect.element(page.getByRole('textbox', { name: '最终结算金额', exact: true })).toHaveValue('');
    await expect.element(page.getByRole('button', { name: '确认取消并结算工单', exact: true })).toBeDisabled();
    expect(host.textContent).not.toContain('参考价 ¥');
    expect(actions.review).not.toHaveBeenCalled();

    const nextReference = { ...reference, referenceSettleFee: '200.00' };
    actions.preview.mockResolvedValueOnce({ status: 'success', preview: nextReference });
    await page.getByRole('button', { name: '计算参考价', exact: true }).click();
    await expect.element(page.getByRole('textbox', { name: '最终结算金额', exact: true })).toHaveValue('200.00');
    expect(actions.preview).toHaveBeenLastCalledWith(null, { requestId: 'cancel-request-1', producedQty: 200 });
  });

  it('打样部分完工不预填金额，填写金额和依据后才能批准取消', async () => {
    actions.preview.mockResolvedValueOnce({ status: 'success', preview: { ...reference, referenceSettleFee: '88.00', calculation: 'PROOF_PARTIAL_MANUAL_V1',
      components: { itemProcessing: '0.00', bagging: '0.00', carton: '0.00', preservedManualCharges: '88.00', shipping: '0.00' } } });
    renderOrder();
    await page.getByRole('button', { name: '批准取消', exact: true }).click();
    await page.getByRole('spinbutton', { name: '已产数量', exact: true }).fill('100');
    await page.getByRole('button', { name: '计算参考价', exact: true }).click();
    await expect.element(page.getByText('打样整单价 ¥ 88.00', { exact: true })).toBeVisible();
    expect(host.textContent).not.toContain('参考价 ¥');
    const amount = page.getByRole('textbox', { name: '最终结算金额', exact: true });
    const submit = page.getByRole('button', { name: '确认取消并结算工单', exact: true });
    await expect.element(amount).toHaveValue('');
    await expect.element(submit).toBeDisabled();
    await amount.fill('88.00');
    await expect.element(submit).toBeDisabled();
    await page.getByRole('textbox', { name: '结算调整原因' }).fill('材料已全部投入');
    await expect.element(submit).toBeEnabled();
  });

  it('减免大于已产费用时列出各项费用，不预填金额，填写金额和依据后才能批准取消', async () => {
    actions.preview.mockResolvedValueOnce({ status: 'success', preview: { ...reference, referenceSettleFee: '0.00', calculation: 'REDUCTION_EXCEEDS_MANUAL_V1',
      components: { itemProcessing: '60.00', bagging: '5.00', carton: '3.80', preservedManualCharges: '-100.00', shipping: '0.00' } } });
    renderOrder();
    await page.getByRole('button', { name: '批准取消', exact: true }).click();
    await page.getByRole('spinbutton', { name: '已产数量', exact: true }).fill('100');
    await page.getByRole('button', { name: '计算参考价', exact: true }).click();
    await expect.element(page.getByText('没有可采用的参考价', { exact: true })).toBeVisible();
    for (const text of ['款式加工 ¥ 60.00', '入袋 ¥ 5.00', '纸箱 ¥ 3.80', '其他收费与减免 -¥ 100.00', '减免大于已产费用，各项合计为负。']) expect(host.textContent).toContain(text);
    const amount = page.getByRole('textbox', { name: '最终结算金额', exact: true });
    const submit = page.getByRole('button', { name: '确认取消并结算工单', exact: true });
    await expect.element(amount).toHaveValue('');
    await amount.fill('0');
    await expect.element(submit).toBeDisabled();
    await page.getByRole('textbox', { name: '结算调整原因' }).fill('与客户核定不收费');
    await expect.element(submit).toBeEnabled();
  });

  it.each([false, true])('混装数量不能换算且合计为负时，不显示参考价金额，并提示清点已装数量（compact=%s）', async (compact) => {
    actions.preview.mockResolvedValueOnce({ status: 'success', preview: { ...reference, referenceSettleFee: '0.00', calculation: 'REDUCTION_EXCEEDS_MANUAL_V1', uncountedPackaging: true,
      components: { itemProcessing: '1.30', bagging: '0.00', carton: '1.00', preservedManualCharges: '-300.00', shipping: '0.00' } } });
    renderOrder(cancellationOrder(), compact);
    await page.getByRole('button', { name: '批准取消', exact: true }).click();
    await page.getByRole('spinbutton', { name: '已产数量', exact: true }).fill('10');
    await page.getByRole('button', { name: '计算参考价', exact: true }).click();
    await expect.element(page.getByText('没有可采用的参考价', { exact: true })).toBeVisible();
    expect(host.textContent).toContain('其他收费与减免 -¥ 300.00');
    expect(host.textContent).toContain('混装各款已产数量不能换算包装数量，以上费用未计入这部分包装费。');
    expect(host.textContent).not.toContain('参考价 ¥');
    await expect.element(page.getByRole('textbox', { name: '最终结算金额', exact: true })).toHaveValue('');
  });

  it('多款工单按清点结果逐款填写已产数量，合计一致并写明依据后才能批准取消', async () => {
    const order = cancellationOrder();
    const item: AdminOrderWorkspaceRow['items'][number] = {
      id: 'item-1', sequence: 1, fig: 1, name: '第一款', quantity: 500, specification: null, paper: '珠光纸', crafts: [], thumbnail: null,
    };
    order.items = [item, { ...item, id: 'item-2', sequence: 2, fig: 2, name: '第二款', quantity: 500 }];
    const estimated: CancellationSettlementPreview = { ...reference, allocationBasis: 'ESTIMATED',
      allocation: [{ orderItemId: 'item-1', producedQty: 60 }, { orderItemId: 'item-2', producedQty: 40 }] };
    actions.preview.mockResolvedValueOnce({ status: 'success', preview: estimated });
    renderOrder(order);
    await page.getByRole('button', { name: '批准取消', exact: true }).click();
    await page.getByRole('spinbutton', { name: '已产数量', exact: true }).fill('100');
    const calculate = page.getByRole('button', { name: '计算参考价', exact: true });
    await calculate.click();
    await expect.element(page.getByText(/本次按计划数量推算：#1 第一款 60 个，#2 第二款 40 个/)).toBeVisible();

    await page.getByRole('button', { name: '逐款填写已产数量', exact: true }).click();
    const counts = page.getByRole('group', { name: '逐款已产数量' });
    const first = counts.getByRole('spinbutton', { name: /第一款/ });
    await expect.element(first).toHaveValue(60);
    await expect.element(page.getByRole('textbox', { name: '最终结算金额', exact: true })).toHaveValue('');
    await first.fill('50');
    await calculate.click();
    await expect.element(page.getByRole('alert')).toHaveTextContent('逐款合计 90 个，须与已产数量 100 个一致。');
    expect(actions.preview).toHaveBeenCalledTimes(1);

    const producedItems = [{ orderItemId: 'item-1', producedQty: 50 }, { orderItemId: 'item-2', producedQty: 50 }];
    actions.preview.mockResolvedValueOnce({ status: 'success', preview: { ...reference, allocationBasis: 'COUNTED', allocation: producedItems } });
    await counts.getByRole('spinbutton', { name: /第二款/ }).fill('50');
    await calculate.click();
    const submit = page.getByRole('button', { name: '确认取消并结算工单', exact: true });
    await expect.element(page.getByRole('textbox', { name: '最终结算金额', exact: true })).toHaveValue('100.00');
    expect(actions.preview).toHaveBeenLastCalledWith(null, { requestId: 'cancel-request-1', producedQty: 100, producedItems });
    await expect.element(submit).toBeDisabled();
    await page.getByRole('textbox', { name: '裁决说明' }).fill('现场逐箱清点');
    await submit.click();
    const dialog = page.getByRole('alertdialog');
    await expect.element(dialog.getByText('各款已产：#1 第一款 50 个，#2 第二款 50 个。', { exact: true })).toBeVisible();
    await dialog.getByRole('button', { name: '确认取消并结算工单', exact: true }).click();
    await expect.poll(() => actions.review.mock.calls.length).toBe(1);
    expect(actions.review).toHaveBeenCalledWith(null, expect.objectContaining({ producedQty: 100, producedItems, reviewRemark: '现场逐箱清点' }));
  });

  it('a failed refresh invalidates an earlier successful preview for the same quantity', async () => {
    await prepareCancellation();
    actions.preview.mockResolvedValueOnce({ status: 'error', message: '参考价暂时无法计算' });
    await page.getByRole('button', { name: '计算参考价', exact: true }).click();
    await expect.element(page.getByRole('alert')).toHaveTextContent('参考价暂时无法计算');
    await expect.element(page.getByRole('textbox', { name: '最终结算金额', exact: true })).toHaveValue('');
    await expect.element(page.getByRole('button', { name: '确认取消并结算工单', exact: true })).toBeDisabled();
    expect(actions.review).not.toHaveBeenCalled();
  });

  it.each([OrderStatus.PENDING_FACTORY, OrderStatus.CONFIRMED])('provides assignment navigation without an extra release command (%s)', async status => {
    const order = baseOrder(); order.status = status; order.canAssignProduction = true;
    renderOrder(order);
    await expect.element(page.getByRole('link', { name: '安排生产师傅', exact: true })).toHaveAttribute('href', `/orders/production?ids=${order.id}`);
    await expect.element(page.getByRole('button', { name: '下发生产', exact: true })).not.toBeInTheDocument();
    expect(actions.release).not.toHaveBeenCalled();
  });

  it.each([
    { action: 'settle', status: OrderStatus.SHIPPED, trigger: '结算', confirm: '结算' },
  ] as const)('$action waits for impact confirmation before writing', async ({ action, status, trigger, confirm }) => {
    const order = baseOrder();
    order.status = status;
    order.capabilities[action] = true;
    renderOrder(order);
    await page.getByRole('region', { name: '待你处理' }).getByRole('button', { name: trigger, exact: true }).click();
    await expect.element(page.getByRole('alertdialog')).toBeVisible();
    expect(actions[action]).not.toHaveBeenCalled();
    await page.getByRole('alertdialog').getByRole('button', { name: '取消', exact: true }).click();
    expect(actions[action]).not.toHaveBeenCalled();
    await page.getByRole('region', { name: '待你处理' }).getByRole('button', { name: trigger, exact: true }).click();
    await page.getByRole('alertdialog').getByRole('button', { name: confirm, exact: true }).click();
    await expect.poll(() => actions[action].mock.calls.length).toBe(1);
    await expect.element(page.getByRole('status')).toHaveTextContent('操作已完成，工单已更新。');
    const refreshed = baseOrder();
    refreshed.revision = order.revision + 1;
    renderOrder(refreshed);
    await expect.element(page.getByRole('status')).toHaveTextContent('操作已完成，工单已更新。');
    expect(host.querySelector('[data-slot="admin-order-decision-panel"]')).toBeNull();
    renderOrder({ ...refreshed, id: 'another-order' });
    expect(host.textContent).not.toContain('操作已完成，工单已更新。');
  });

  it.each([
    { action: 'reject', trigger: '驳回', label: '确认驳回工单' },
    { action: 'hold', trigger: '暂停', label: '确认暂停工单' },
    { action: 'resume', trigger: '恢复生产', label: '确认恢复生产' },
  ] as const)('$action confirms the existing reason without asking for a new server field', async ({ action, trigger, label }) => {
    const order = baseOrder();
    order.capabilities[action] = true;
    if (action === 'resume') order.currentHold = { id: 'hold-1', reasonCode: 'PAPER_OUT', reasonNote: '缺少铜版纸' };
    renderOrder(order);
    await page.getByRole('region', { name: '待你处理' }).getByRole('button', { name: trigger, exact: true }).click();
    await expect.element(page.getByRole('button', { name: label, exact: true })).toBeDisabled();
    await page.getByRole('textbox', { name: '裁决说明' }).fill('已与客户核对本次处理依据');
    await page.getByRole('button', { name: label, exact: true }).click();
    const dialog = page.getByRole('alertdialog');
    await expect.element(dialog).toHaveTextContent('已与客户核对本次处理依据');
    expect(dialog.element().querySelector('textarea')).toBeNull();
    expect(actions[action]).not.toHaveBeenCalled();
    await dialog.getByRole('button', { name: label, exact: true }).click();
    await expect.poll(() => actions[action].mock.calls.length).toBe(1);
    expect(actions[action].mock.calls[0][0]).toMatchObject(action === 'resume'
      ? { holdDecisionId: 'hold-1', recoveryEvidence: { resolution: '已与客户核对本次处理依据' } }
      : { reasonNote: '已与客户核对本次处理依据' });
  });

  it('暂停原因变化后清空原说明，提示保留到工单刷新后，并按新的暂停记录提交', async () => {
    actions.resume.mockResolvedValueOnce({ status: 'error', code: 'HOLD_CHANGED', message: '暂停原因已变化，本次没有恢复生产。' });
    const held = { ...baseOrder(), status: OrderStatus.ON_HOLD, currentHold: { id: 'hold-1', reasonCode: 'PAPER_OUT', reasonNote: '缺少铜版纸' } };
    held.capabilities.resume = true;
    renderOrder(held);
    const open = page.getByRole('button', { name: '恢复生产', exact: true });
    const confirm = page.getByRole('button', { name: '确认恢复生产', exact: true });
    const note = page.getByRole('textbox', { name: '裁决说明' });
    await open.click();
    await expect.element(page.getByText('当前暂停原因：纸张库存不足，缺少铜版纸', { exact: true })).toBeVisible();
    await note.fill('纸张已经到厂');
    await confirm.click();
    await page.getByRole('alertdialog').getByRole('button', { name: '确认恢复生产', exact: true }).click();
    await expect.element(page.getByText('暂停原因已变化，本次没有恢复生产。', { exact: true })).toBeVisible();
    renderOrder({ ...held, currentHold: { id: 'hold-2', reasonCode: 'DESIGN_ERROR', reasonNote: '第二款文字有误' } });
    await expect.element(page.getByText('暂停原因已变化，本次没有恢复生产。', { exact: true })).toBeVisible();
    await open.click();
    await expect.element(page.getByText('当前暂停原因：设计图有误，第二款文字有误', { exact: true })).toBeVisible();
    await expect.element(note).toHaveValue('');
    await note.fill('已更换正确设计图');
    await confirm.click();
    await page.getByRole('alertdialog').getByRole('button', { name: '确认恢复生产', exact: true }).click();
    await expect.poll(() => actions.resume.mock.calls.length).toBe(2);
    expect(actions.resume.mock.calls[1][0]).toMatchObject({ holdDecisionId: 'hold-2', recoveryEvidence: { resolution: '已更换正确设计图' } });
  });

  it('shows pending and failed results visibly while a confirmed action is running', async () => {
    let finish!: (result: { status: 'error'; message: string }) => void;
    actions.settle.mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
    const order = baseOrder();
    order.status = OrderStatus.SHIPPED;
    order.capabilities.settle = true;
    renderOrder(order);
    await page.getByRole('button', { name: '结算', exact: true }).click();
    await page.getByRole('alertdialog').getByRole('button', { name: '结算', exact: true }).click();
    expect(actions.settle).toHaveBeenCalledWith(expect.objectContaining({ orderId: order.id }));
    await expect.element(page.getByText('正在处理，请稍候…', { exact: true })).toBeVisible();
    finish({ status: 'error', message: '工单版本已变化，请刷新后重试。' });
    await expect.element(page.getByRole('alert')).toHaveTextContent('工单版本已变化');
    await expect.element(page.getByRole('alert')).toBeVisible();
  });

  it('confirms and submits the edited existing reason after dismissing an earlier confirmation', async () => {
    const order = baseOrder();
    order.capabilities.hold = true;
    renderOrder(order);
    await page.getByRole('button', { name: '暂停', exact: true }).click();
    const note = page.getByRole('textbox', { name: '裁决说明' });
    await note.fill('待补客户文件');
    await page.getByRole('button', { name: '确认暂停工单', exact: true }).click();
    await expect.element(page.getByRole('alertdialog')).toHaveTextContent('待补客户文件');
    await page.getByRole('alertdialog').getByRole('button', { name: '取消', exact: true }).click();
    await expect.element(page.getByRole('alertdialog')).not.toBeInTheDocument();
    expect(actions.hold).not.toHaveBeenCalled();
    await note.fill('已收到文件，等待客户确认颜色');
    await page.getByRole('button', { name: '确认暂停工单', exact: true }).click();
    const dialog = page.getByRole('alertdialog');
    await expect.element(dialog).toHaveTextContent('已收到文件，等待客户确认颜色');
    expect(dialog.element().textContent).not.toContain('待补客户文件');
    await dialog.getByRole('button', { name: '确认暂停工单', exact: true }).click();
    await expect.poll(() => actions.hold.mock.calls.length).toBe(1);
    expect(actions.hold.mock.calls[0][0]).toMatchObject({ reasonNote: '已收到文件，等待客户确认颜色' });
  });

  it('已有地址发货的取消申请只能驳回：不渲染批准取消，也不会请求取消结算预览', async () => {
    const order = cancellationOrder();
    order.status = OrderStatus.PACKING;
    order.pendingChangeRequest = { ...order.pendingChangeRequest!, approvalBlockedReason: '工单已有地址发货，不能批准取消，请驳回该申请' };
    renderOrder(order);
    await expect.element(page.getByRole('note')).toHaveTextContent('工单已有地址发货，不能批准取消，请驳回该申请');
    await expect.element(page.getByRole('button', { name: '拒绝申请', exact: true })).toBeVisible();
    expect([...host.querySelectorAll('button')].map((button) => button.textContent?.trim())).toEqual(['拒绝申请']);
    expect(actions.preview).not.toHaveBeenCalled();
  });

  // 业主 2026-10-02：点「打印」即记已打印。待打印时只给「打印」（打开打印页，关闭打印对话框即记录），
  // 「加入待打印」只留给已打印过、要补打进队列的工单；点过打印回到本页刷新一次。
  it('offers one print entry while printing is pending and refreshes once on return', async () => {
    const order = baseOrder();
    order.status = OrderStatus.RELEASED;
    order.printPending = true;
    order.capabilities = { ...order.capabilities, createPrint: false, markPrinted: true };
    renderOrder(order);
    const link = page.getByRole('link', { name: '打印', exact: true });
    await expect.element(link).toHaveAttribute('href', '/print/orders/order-1?autoprint=1');
    await expect.element(link).toHaveAttribute('target', '_blank');
    await expect.element(page.getByRole('button', { name: '加入待打印', exact: true })).not.toBeInTheDocument();
    window.dispatchEvent(new Event('focus'));
    expect(actions.refresh).not.toHaveBeenCalled();
    const stay = (event: MouseEvent) => event.preventDefault();
    document.addEventListener('click', stay, true);
    try { await link.click(); } finally { document.removeEventListener('click', stay, true); }
    window.dispatchEvent(new Event('focus'));
    window.dispatchEvent(new Event('focus'));
    await expect.poll(() => actions.refresh.mock.calls.length, { timeout: 2000 }).toBe(1);

    renderOrder({ ...order, printPending: false, capabilities: { ...order.capabilities, createPrint: true, markPrinted: false } });
    await expect.element(page.getByRole('button', { name: '加入待打印', exact: true })).toBeVisible();
    await expect.element(page.getByRole('link', { name: '打印', exact: true })).not.toBeInTheDocument();
  });

  it('keeps the shipping blocker and recovery path visible without an enabled shipping action', () => {
    const order = baseOrder();
    order.status = OrderStatus.PACKING;
    order.shipDisabledReason = '仍有生产工序未完成';
    order.shipRecoveryHref = '/orders/order-1#detail-business-records';
    renderOrder(order);
    expect(host.textContent).toContain('暂不能发货：仍有生产工序未完成');
    expect(host.querySelector('a[href="/orders/order-1#detail-business-records"]')?.textContent).toContain('查看发货前置条件');

    // 没有可定位的处理位置时只说明原因，不给无法到达的链接。
    renderOrder({ ...order, shipRecoveryHref: null });
    expect(host.textContent).toContain('暂不能发货：仍有生产工序未完成');
    expect(host.textContent).not.toContain('查看发货前置条件');
  });

  it.each(['pricing', 'shipping'] as const)('keeps the %s receipt when the refreshed version removes inline operations', async (kind) => {
    const order = baseOrder();
    order.capabilities.hold = true;
    order.inlineOperations = { pricing: kind === 'pricing' ? 'factory' : null, shipping: null, fulfillment: null };
    renderOrder(order);
    await page.getByRole('button', { name: '完成内联操作', exact: true }).click();
    const text = kind === 'pricing' ? '核价已确认' : '工单已发货';
    await expect.element(page.getByRole('status')).toHaveTextContent(text);
    renderOrder({ ...baseOrder(), revision: order.revision + 1, inlineOperations: null });
    await expect.element(page.getByRole('status')).toHaveTextContent(text);
    expect(host.querySelector('[data-slot="admin-order-decision-panel"]')).toBeNull();
    renderOrder({ ...baseOrder(), id: 'another-order' });
    expect(host.textContent).not.toContain(text);
  });
});

function cancellationOrder(): AdminOrderWorkspaceRow {
  return { ...baseOrder(),
    capabilities: { ...baseOrder().capabilities, reviewChange: true },
    pendingChangeRequest: { id: 'cancel-request-1', type: 'CANCEL', reason: '客户取消', createdAt: '2026-09-07T01:00:00.000Z' },
  };
}
function baseOrder(): AdminOrderWorkspaceRow {
  return {
    id: 'order-1', orderNo: 'GD-260907-001', revision: 2, workOrderVersion: 1,
    customName: '春节红包',
    submitter: { id: 'sales-1', name: '业务员甲' }, status: OrderStatus.CONFIRMED,
    statusSummary: null, isUrgent: false, isStarred: false,
    createdAt: '2026-09-07T01:00:00.000Z', submittedAt: '2026-09-07T01:00:00.000Z',
    promisedDate: '2026-09-10', dueAlert: null, itemCount: 1, totalQuantity: 1000,
    craftSummary: '烫金', thumbnail: null, items: [],
    fee: { amount: '1000.00', source: 'CONFIRMED', estimated: false },
    feeStages: { quoted: '1000.00', confirmed: '1000.00', settled: null, active: 'CONFIRMED' },
    priceComparison: {
      quoted: { amount: '1000.00', versions: { processing: null, logistics: null } },
      current: { amount: '1000.00', versions: { processing: null, logistics: null } },
      quoteToken: `create-order-quote-v2:${'a'.repeat(64)}`, hasVersionDiff: false,
    },
    priceComparisonError: null, confirmationPreflight: { ok: true, issues: [] },
    capabilities: { confirm: false, reject: false, hold: false, resume: false, release: false, ship: false, settle: false, createPrint: false, markPrinted: false, reviewChange: false, completeProduction: false },
    billing: null, pendingChangeRequest: null, printPending: false, pendingPrintJobId: null, trackingNo: null,
    progress: { orderTotal: '1000', foilingProgress: '0', packingProgress: '0', foilingOverLimit: false, packingOverLimit: false, packingAhead: false, stagnant: false, stagnationDays: 0, firstClaimedAt: null },
    logs: [],
  };
}

import { beforeEach, describe, expect, it, vi } from 'vitest';

const actions = vi.hoisted(() => ({ submit: vi.fn(), read: vi.fn() }));
vi.mock('@/actions/order', () => ({ submitOrderAction: actions.submit, readOrderSubmissionResultAction: actions.read }));

import { readCreatedOrderSubmission, submitCreatedOrder } from '../created-order-submission';

describe('提交已建工单', () => {
  beforeEach(() => { actions.submit.mockReset(); actions.read.mockReset(); });

  it('拿到成功结果时不再核对原工单', async () => {
    actions.submit.mockResolvedValue({ status: 'success', readyForProduction: true, quotedFee: '12.00', quotedFeeCompleteness: 'EXCLUDES_MANUAL_ITEMS' });
    expect(await submitCreatedOrder('order-1', 'token')).toEqual({ status: 'submitted', readyForProduction: true, manualQuote: true });
    expect(actions.read).not.toHaveBeenCalled();
  });

  it('回执中断或状态已变化时，原工单已提交就按成功处理', async () => {
    actions.read.mockResolvedValue({ state: 'submitted', readyForProduction: false, quotedFeeCompleteness: 'COMPLETE' });
    const expected = { status: 'submitted', readyForProduction: false, manualQuote: false };
    actions.submit.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    expect(await submitCreatedOrder('order-1', 'token')).toEqual(expected);
    actions.submit.mockResolvedValueOnce({ status: 'error', message: '工单状态不能从 CONFIRMED 直接切到 PENDING_FACTORY' });
    expect(await submitCreatedOrder('order-1', 'token')).toEqual(expected);
  });

  it('原工单仍是草稿时保留提交失败的原因', async () => {
    actions.read.mockResolvedValue({ state: 'draft' });
    actions.submit.mockResolvedValue({ status: 'error', message: '第 1 款缺少设计图片，请上传后再提交' });
    expect(await submitCreatedOrder('order-1', 'token')).toEqual({
      status: 'blocked', message: '草稿已安全保存，但提交失败：第 1 款缺少设计图片，请上传后再提交',
    });
  });

  it.each([
    ['rejected', '工单已提交，但被退回。请打开工单修改后重新提交。'],
    ['cancelled', '工单已取消，没有提交。请打开工单查看，需要时重新建单。'],
    ['missing', '找不到已建的工单。请到工单列表核对后再建单。'],
  ])('原工单为 %s 时停止重试并说明', async (state, message) => {
    actions.read.mockResolvedValue({ state });
    expect(await readCreatedOrderSubmission('order-1')).toEqual({ status: 'blocked', message });
  });

  it('无法核对时不当作未提交', async () => {
    actions.read.mockRejectedValue(new TypeError('Failed to fetch'));
    expect((await readCreatedOrderSubmission('order-1')).status).toBe('blocked');
  });
});

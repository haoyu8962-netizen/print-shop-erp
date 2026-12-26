import Decimal from 'decimal.js';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Role } from '../../generated/prisma/enums';

const {
  requirePermissionMock,
  createCreditMock,
  confirmMock,
  generateMock,
  markPaidMock,
  resumeCreditMock,
  revalidatePathMock,
} = vi.hoisted(() => ({
  resumeCreditMock: vi.fn(),
  requirePermissionMock: vi.fn(),
  createCreditMock: vi.fn(),
  confirmMock: vi.fn(),
  generateMock: vi.fn(),
  markPaidMock: vi.fn(),
  revalidatePathMock: vi.fn(),
}));

vi.mock('@/lib/auth/permissions', () => ({
  requirePermission: requirePermissionMock,
}));
vi.mock('@/lib/agent-monthly-billing/commands', () => ({
  confirmAgentMonthlyBill: confirmMock,
  createAgentMonthlyBillCredit: createCreditMock,
  markAgentMonthlyBillPaid: markPaidMock,
  resumeAgentMonthlyBillCreditAllocation: resumeCreditMock,
}));
vi.mock('@/lib/agent-monthly-billing/generation', () => ({
  generateAgentMonthlyBillsForPeriod: generateMock,
}));
vi.mock('next/cache', () => ({ revalidatePath: revalidatePathMock }));

import {
  createAgentMonthlyBillCreditAction,
  confirmAgentMonthlyBillAction,
  generateAgentMonthlyBillsAction,
  markAgentMonthlyBillPaidAction,
  resumeAgentMonthlyBillCreditAction,
} from '../agent-monthly-bill';
import { AgentMonthlyBillAllocationUnfinishedError, AgentMonthlyBillingError, AgentMonthlyBillReviewRequiredError } from '@/lib/agent-monthly-billing/errors';

/** 本笔金额中尚未计入的部分为 remaining，其余已计入草稿账单。 */
function allocation(requested: string, remaining: string) {
  const pending = new Decimal(requested).minus(remaining).toFixed(2);
  return { kind: '补收' as const, requested, confirmed: '0.00', pending, remaining };
}

beforeEach(() => {
  vi.clearAllMocks();
  requirePermissionMock.mockResolvedValue({ id: 'admin-1', role: Role.ADMIN });
  confirmMock.mockResolvedValue({ status: 'CONFIRMED' });
  generateMock.mockResolvedValue({ period: '2026-08', errors: [], generated: [{ id: 'bill-1', created: true }], unchanged: [] });
  markPaidMock.mockResolvedValue({
    billId: 'bill-1',
    status: 'PAID',
    amount: '88.00',
    receivedAt: new Date('2026-06-01T00:00:00.000Z'),
  });
  createCreditMock.mockResolvedValue({
    creditId: 'credit-1',
    requestedAmount: '-10.00',
    allocatedBillIds: [],
    creditAllocated: false,
    allocation: allocation('10.00', '10.00'),
  });
  resumeCreditMock.mockResolvedValue({
    creditId: 'credit-1',
    requestedAmount: '10.00',
    allocatedBillIds: ['draft-1'],
    creditAllocated: true,
    allocation: allocation('10.00', '0.00'),
  });
});

describe('agent monthly bill actions', () => {
  const cases: Array<{
    name: string;
    submit: typeof generateAgentMonthlyBillsAction;
    values: Record<string, string>;
    command: typeof generateMock;
    permission: string;
  }> = [
    {
      name: 'generate',
      submit: generateAgentMonthlyBillsAction,
      values: { period: '2026-08' },
      command: generateMock,
      permission: 'bill:manage',
    },
    {
      name: 'confirm',
      submit: confirmAgentMonthlyBillAction.bind(null, 'bill-1'),
      values: { idempotencyKey: 'confirm-1', reviewToken: 'a'.repeat(64) },
      command: confirmMock,
      permission: 'bill:manage',
    },
    {
      name: 'receive payment',
      submit: markAgentMonthlyBillPaidAction.bind(null, 'bill-1'),
      values: { idempotencyKey: 'receipt-1' },
      command: markPaidMock,
      permission: 'bill:mark-paid',
    },
    {
      name: 'record credit',
      submit: createAgentMonthlyBillCreditAction.bind(null, 'bill-1'),
      values: { idempotencyKey: 'credit-1', sourceItemId: 'item-1', amount: '10.00', reason: '质量调整' },
      command: createCreditMock,
      permission: 'bill:manage',
    },
    {
      name: 'resume credit allocation',
      submit: resumeAgentMonthlyBillCreditAction.bind(null, 'bill-1'),
      values: { creditId: 'credit-1' },
      command: resumeCreditMock,
      permission: 'bill:manage',
    },
  ];

  function form(values: Record<string, string>): FormData {
    const result = new FormData();
    for (const [key, value] of Object.entries(values)) result.set(key, value);
    result.set('$ACTION_REF_1', '');
    result.set('$ACTION_1:0', '{"id":"framework-reference","bound":"$@1"}');
    result.set('$ACTION_1:1', '[null]');
    result.set('$ACTION_KEY', 'framework-form-state-key');
    return result;
  }

  it.each(cases)('accepts React protocol fields when $name uses a strict business schema', async ({ submit, values, command, permission }) => {
    await expect(submit(null, form(values))).resolves.toMatchObject({ status: 'success' });
    expect(requirePermissionMock).toHaveBeenCalledWith(permission);
    expect(command).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(command.mock.calls)).not.toContain('$ACTION_');
  });

  it.each(cases)('rejects unknown business keys with Chinese feedback when attempting to $name', async ({ name, submit, values, command }) => {
    const input = form(values);
    input.set('unknownBusinessKey', 'untrusted');
    await expect(submit(null, input)).resolves.toEqual({
      status: 'invalid',
      fieldErrors: { _: ['提交内容包含页面不支持的字段，请刷新后重试'] },
      // 只有抵扣或补收录入会带回未保存的输入。
      ...(name === 'record credit' ? { entry: { direction: 'CREDIT', amount: '10.00', reason: '质量调整' } } : {}),
    });
    expect(command).not.toHaveBeenCalled();
    expect(revalidatePathMock).not.toHaveBeenCalled();
  });

  it.each(cases)('requires permission before parsing or writing when attempting to $name', async ({ submit, values, command }) => {
    requirePermissionMock.mockRejectedValueOnce(new Error('无权操作'));
    await expect(submit(null, form(values))).rejects.toThrow('无权操作');
    expect(command).not.toHaveBeenCalled();
    expect(revalidatePathMock).not.toHaveBeenCalled();
  });

  it.each(cases)('操作超时时提示核对后重试 $name', async ({ submit, values, command }) => {
    command.mockRejectedValueOnce({ code: 'P2028' });
    await expect(submit(null, form(values))).resolves.toMatchObject({
      status: 'error', message: expect.stringContaining('核对后重试'),
    });
  });

  it('does not silently discard non-string unknown business fields', async () => {
    const input = new FormData();
    input.set('idempotencyKey', 'receipt-1');
    input.set('amount', new Blob(['0.01']), 'amount.txt');
    await expect(markAgentMonthlyBillPaidAction('bill-1', null, input)).resolves.toMatchObject({ status: 'invalid' });
    expect(markPaidMock).not.toHaveBeenCalled();
  });

  it.each([
    ['idempotencyKey', ''],
    ['paymentMethod', 'x'.repeat(101)],
    ['referenceNo', 'x'.repeat(101)],
  ])('keeps invalid %s feedback in business language', async (key, value) => {
    const input = new FormData();
    input.set('idempotencyKey', 'receipt-1');
    input.set(key, value);
    const result = await markAgentMonthlyBillPaidAction('bill-1', null, input);
    expect(result.status).toBe('invalid');
    expect(JSON.stringify(result)).not.toMatch(/Too small|Too big|Invalid|Unrecognized/);
    expect(markPaidMock).not.toHaveBeenCalled();
  });

  it('rejects any client-supplied payment amount', async () => {
    const form = new FormData();
    form.set('idempotencyKey', 'receipt-1');
    form.set('amount', '0.01');

    await expect(
      markAgentMonthlyBillPaidAction('bill-1', null, form),
    ).resolves.toMatchObject({ status: 'invalid' });
    expect(requirePermissionMock).toHaveBeenCalledWith('bill:mark-paid');
    expect(markPaidMock).not.toHaveBeenCalled();
  });

  it('refreshes only v2 owner routes after a successful receipt', async () => {
    const form = new FormData();
    form.set('idempotencyKey', 'receipt-1');

    await expect(
      markAgentMonthlyBillPaidAction('bill-1', null, form),
    ).resolves.toMatchObject({ status: 'success', billStatus: 'PAID' });
    expect(revalidatePathMock).toHaveBeenCalledWith('/owner/agent-bills');
    expect(revalidatePathMock).toHaveBeenCalledWith('/owner/agent-bills/unbilled');
    expect(revalidatePathMock).toHaveBeenCalledWith('/sales/bills');
    expect(revalidatePathMock).toHaveBeenCalledWith('/sales/bills/[id]', 'page');
    expect(revalidatePathMock).toHaveBeenCalledWith(
      '/owner/agent-bills/bill-1',
    );
    expect(revalidatePathMock).not.toHaveBeenCalledWith('/owner/bills');
  });

  it('binds a credit source to the bill selected by the route', async () => {
    const form = new FormData();
    form.set('idempotencyKey', 'credit-1');
    form.set('sourceItemId', 'item-1');
    form.set('amount', '10.00');
    form.set('reason', '质量调整');

    await expect(
      createAgentMonthlyBillCreditAction('bound-bill', null, form),
    ).resolves.toMatchObject({ status: 'success' });
    expect(createCreditMock).toHaveBeenCalledWith(
      {
        expectedBillId: 'bound-bill',
        idempotencyKey: 'credit-1',
        sourceItemId: 'item-1',
        // 旧页面不带方向时按抵扣处理。
        direction: 'CREDIT',
        amount: '10.00',
        reason: '质量调整',
      },
      { id: 'admin-1', role: Role.ADMIN },
    );
  });

  it('passes a surcharge direction through and names it in the receipt (owner 2026-10-01)', async () => {
    const form = new FormData();
    form.set('idempotencyKey', 'surcharge-1');
    form.set('sourceItemId', 'item-1');
    form.set('direction', 'SURCHARGE');
    form.set('amount', '12.00');
    form.set('reason', '少收快递费');
    await expect(createAgentMonthlyBillCreditAction('bound-bill', null, form))
      .resolves.toMatchObject({ status: 'success', message: expect.stringMatching(/^补收已记录/) });
    expect(createCreditMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ direction: 'SURCHARGE', amount: '12.00' }),
      { id: 'admin-1', role: Role.ADMIN },
    );
    // Codex 审查 P3：重排了草稿不等于本笔已入账（可能留给更早草稿或超出金额上限）。
    createCreditMock.mockResolvedValueOnce({ creditId: 'c-2', requestedAmount: '12.00', allocatedBillIds: ['draft-6'], creditAllocated: false, allocation: allocation('12.00', '12.00') });
    form.set('idempotencyKey', 'surcharge-3');
    await expect(createAgentMonthlyBillCreditAction('bound-bill', null, form))
      .resolves.toMatchObject({ status: 'success', message: '补收已记录，待计入后续账单' });
    createCreditMock.mockResolvedValueOnce({ creditId: 'c-3', requestedAmount: '12.00', allocatedBillIds: ['draft-6'], creditAllocated: true, allocation: allocation('12.00', '0.00') });
    form.set('idempotencyKey', 'surcharge-4');
    await expect(createAgentMonthlyBillCreditAction('bound-bill', null, form))
      .resolves.toMatchObject({ status: 'success', message: '补收已记录。草稿暂计 ¥ 12.00。' });
    // 抵扣只计入一部分时，说明已计入与剩余金额；已确认账单上的计入同样算作已计入。
    form.set('direction', 'CREDIT');
    form.set('amount', '30.00');
    createCreditMock.mockResolvedValueOnce({ creditId: 'c-4', requestedAmount: '-30.00', allocatedBillIds: [], creditAllocated: true, allocation: { kind: '抵扣', requested: '30.00', confirmed: '15.00', pending: '5.00', remaining: '10.00' } });
    form.set('idempotencyKey', 'credit-5');
    await expect(createAgentMonthlyBillCreditAction('bound-bill', null, form))
      .resolves.toMatchObject({ status: 'success', message: '抵扣已记录。已抵扣 ¥ 15.00，草稿暂计 ¥ 5.00，待抵扣 ¥ 10.00。余额将计入后续账单，无需再次录入。' });
    form.set('direction', 'REFUND');
    form.set('idempotencyKey', 'surcharge-2');
    await expect(createAgentMonthlyBillCreditAction('bound-bill', null, form))
      .resolves.toMatchObject({ status: 'invalid' });
  });
});

it('抵扣或补收未保存时原样带回类型、金额和原因', async () => {
  const form = new FormData();
  for (const [key, value] of Object.entries({ idempotencyKey: 'surcharge-8', sourceItemId: 'item-1', direction: 'SURCHARGE', amount: '10.001', reason: ' 少收快递费' })) form.set(key, value);
  await expect(createAgentMonthlyBillCreditAction('bill-1', null, form)).resolves.toEqual({
    status: 'invalid',
    fieldErrors: { amount: ['金额无效，请填写最多两位小数的正数'] },
    entry: { direction: 'SURCHARGE', amount: '10.001', reason: ' 少收快递费' },
  });
  expect(createCreditMock).not.toHaveBeenCalled();

  form.set('amount', '9999999999');
  createCreditMock.mockRejectedValueOnce(new AgentMonthlyBillingError('补收金额过大，超出账单金额上限，请核对后重新录入'));
  await expect(createAgentMonthlyBillCreditAction('bill-1', null, form)).resolves.toEqual({
    status: 'error',
    message: '补收金额过大，超出账单金额上限，请核对后重新录入',
    entry: { direction: 'SURCHARGE', amount: '9999999999', reason: ' 少收快递费' },
  });
});

it('保存成功但计入失败时说明已保存并刷新页面，继续计入只提交原记录', async () => {
  const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const unfinished = new AgentMonthlyBillAllocationUnfinishedError('credit-9', '补收', { cause: new Error('事务超时') });
  const form = new FormData();
  for (const [key, value] of Object.entries({ idempotencyKey: 'surcharge-9', sourceItemId: 'item-1', direction: 'SURCHARGE', amount: '10.00', reason: '少收快递费' })) form.set(key, value);
  createCreditMock.mockRejectedValueOnce(unfinished);
  const expected = { status: 'error', message: '补收已保存，无需重新录入；计入后续账单未完成，请重试计入', adjustmentSaved: true };
  await expect(createAgentMonthlyBillCreditAction('bill-1', null, form)).resolves.toEqual(expected);
  expect(revalidatePathMock).toHaveBeenCalledWith('/owner/agent-bills/[id]/credits/[itemId]/new', 'page');
  expect(log).toHaveBeenCalledWith('[agent-bill:credit] allocation unfinished', expect.objectContaining({ creditId: 'credit-9', message: '事务超时' }));

  const resume = new FormData();
  resume.set('creditId', 'credit-9');
  resumeCreditMock.mockRejectedValueOnce(unfinished);
  await expect(resumeAgentMonthlyBillCreditAction('bill-1', null, resume)).resolves.toEqual(expected);
  await expect(resumeAgentMonthlyBillCreditAction('bill-1', null, resume)).resolves.toEqual({ status: 'success', message: '补收已记录。草稿暂计 ¥ 10.00。' });
  expect(resumeCreditMock).toHaveBeenLastCalledWith({ creditId: 'credit-9', expectedBillId: 'bill-1' }, { id: 'admin-1', role: Role.ADMIN });
  expect(createCreditMock).toHaveBeenCalledTimes(1);
  log.mockRestore();
});

it('确认账单须带上已核对内容的标识；内容变化时返回提示并更新页面', async () => {
  const form = new FormData();
  form.set('idempotencyKey', 'confirm-2');
  await expect(confirmAgentMonthlyBillAction('bill-1', null, form)).resolves.toEqual({
    status: 'invalid', fieldErrors: { reviewToken: ['无法判断当前页面的账单内容是否最新，请刷新页面核对后再确认'] },
  });
  expect(confirmMock).not.toHaveBeenCalled();

  form.set('reviewToken', 'b'.repeat(64));
  confirmMock.mockRejectedValueOnce(new AgentMonthlyBillReviewRequiredError('1120.00'));
  await expect(confirmAgentMonthlyBillAction('bill-1', null, form)).resolves.toEqual({
    status: 'error', message: '账单内容已更新，当前整单金额 ¥ 1,120.00，请核对后再次确认',
  });
  expect(confirmMock).toHaveBeenCalledWith('bill-1', { id: 'admin-1', role: Role.ADMIN }, 'confirm-2', 'b'.repeat(64));
  expect(revalidatePathMock).toHaveBeenCalledWith('/owner/agent-bills/bill-1');
});

it('部分抵扣显示草稿金额与剩余金额', async () => {
  const form = new FormData();
  for (const [key, value] of Object.entries({ sourceItemId: 'item-1', direction: 'CREDIT', amount: '100.00', reason: '多收', idempotencyKey: 'partial-1' })) form.set(key, value);
  createCreditMock.mockResolvedValueOnce({ allocatedBillIds: ['draft-6'], creditAllocated: true,
    allocation: { kind: '抵扣', requested: '100.00', confirmed: '0.00', pending: '15.00', remaining: '85.00' } });
  await expect(createAgentMonthlyBillCreditAction('bound-bill', null, form)).resolves.toMatchObject({
    status: 'success', message: '抵扣已记录。草稿暂计 ¥ 15.00，待抵扣 ¥ 85.00。余额将计入后续账单，无需再次录入。',
  });
});

it('不向生成服务传递无效年份', async () => {
  const form = new FormData(); form.set('period', '0026-02');
  await expect(generateAgentMonthlyBillsAction(null, form)).resolves.toMatchObject({ status: 'invalid' });
  expect(generateMock).not.toHaveBeenCalled();
});

it('月账生成超过数据库参数上限时显示账期，未知错误继续抛出', async () => {
  const form = new FormData(); form.set('period', '2026-08');
  generateMock.mockRejectedValueOnce({ code: 'P2029' }).mockRejectedValueOnce(new Error('unexpected'));
  await expect(generateAgentMonthlyBillsAction(null, form)).resolves.toMatchObject({ status: 'error', message: expect.stringMatching(/2026-08.*未更新/) });
  await expect(generateAgentMonthlyBillsAction(null, form)).rejects.toThrow('unexpected');
});

it('shows partial billing failures instead of a success receipt', async () => {
  generateMock.mockResolvedValue({ period: '2026-08', generated: [], unchanged: [{ billId: 'frozen-1' }], errors: [{ agentUserId: 'agent', message: '工单 GD-1：结算金额不一致' }] });
  const form = new FormData(); form.set('period', '2026-08');
  await expect(generateAgentMonthlyBillsAction(null, form)).resolves.toEqual({
    status: 'error',
    message: '2026-08 账单：新建 0 张，更新草稿 0 张，已确认的 1 张未改动；1 处金额异常，所属销售当月账单未更新：工单 GD-1：结算金额不一致',
  });
});

it('counts new drafts, updated drafts and untouched confirmed bills separately', async () => {
  const form = new FormData(); form.set('period', '2026-08');
  generateMock.mockResolvedValue({ period: '2026-08', errors: [], unchanged: [{ billId: 'paid-1' }, { billId: 'confirmed-1' }], generated: [] });
  await expect(generateAgentMonthlyBillsAction(null, form)).resolves.toEqual({ status: 'success', message: '2026-08 账单：新建 0 张，更新草稿 0 张，已确认的 2 张未改动' });
  generateMock.mockResolvedValue({ period: '2026-08', errors: [], unchanged: [], generated: [{ billId: 'new-1', created: true }, { billId: 'draft-1', created: false }, { billId: 'draft-2', created: false }] });
  await expect(generateAgentMonthlyBillsAction(null, form)).resolves.toEqual({ status: 'success', message: '2026-08 账单：新建 1 张，更新草稿 2 张' });
});

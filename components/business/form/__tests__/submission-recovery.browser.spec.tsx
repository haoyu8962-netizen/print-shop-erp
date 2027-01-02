import { flushSync } from 'react-dom';
import { createRoot, type Root } from 'react-dom/client';
import type { ComponentProps, ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { page } from 'vitest/browser';
import '@/app/globals.css';

const { mocks, submit, preview } = vi.hoisted(() => {
  const mocks = { submit: vi.fn(), preview: vi.fn(), push: vi.fn() };
  // 绑定参数会排在前面，最后一个参数始终是表单内容。
  return { mocks, submit: (...args: unknown[]) => mocks.submit(args.at(-1)), preview: (...args: unknown[]) => mocks.preview(args.at(-1)) };
});
vi.mock('@/actions/order', () => ({
  previewOrderPricingReviewAction: preview, finalizeOrderPricingAction: submit, createOrderChangeRequestAction: submit,
  createReworkOrderAction: submit, updateOrderAction: submit,
}));
vi.mock('@/actions/agent-monthly-bill', () => ({ generateAgentMonthlyBillsAction: submit }));
vi.mock('@/actions/production-dispatch', () => ({
  registerProductionCompletionAction: submit, publishProductionDispatchAction: submit,
  allocateProductionWagesAction: submit, reviewProductionFactAction: submit,
}));
vi.mock('@/actions/production-operations', () => ({ reportProductionOperationAction: submit, reportProductionProgressAction: submit }));
vi.mock('@/actions/report-disputes', () => ({ createReportDisputeAction: submit, reviewReportDisputeAction: submit }));
vi.mock('@/actions/task-disputes', () => ({ createTaskDisputeAction: submit, reviewTaskDisputeAction: submit }));
vi.mock('@/actions/owner-piecework-rules', () => ({ mutatePieceworkRulesAction: submit }));
vi.mock('@/actions/owner-personal-piecework', () => ({ mutatePersonalPieceworkAction: submit }));
vi.mock('@/actions/owner-piecework-cancellation', () => ({ reviewPieceworkCancellationAction: vi.fn(), cancelPieceworkPlanAction: vi.fn() }));
vi.mock('next/navigation', async (original) => ({
  ...await original<typeof import('next/navigation')>(), useRouter: () => ({ push: mocks.push, refresh: vi.fn(), replace: vi.fn() }),
}));
vi.mock('next/link', () => ({
  __esModule: true,
  default: ({ prefetch, onNavigate, ...props }: ComponentProps<'a'> & { prefetch?: boolean; onNavigate?: unknown }) => {
    void prefetch; void onNavigate;
    return <a {...props} />;
  },
  useLinkStatus: () => ({ pending: false }),
}));
vi.mock('next/form', () => ({ default: (props: ComponentProps<'form'>) => <form {...props} /> }));

import { ErrorBoundary } from '@/components/ui-business';
import { Input } from '@/components/ui/input';
import { AccountForm } from '@/components/business/account/AccountForm';
import { ConfirmAgentMonthlyBillForm, CreateAgentMonthlyBillCreditForm, GenerateAgentMonthlyBillsForm, MarkAgentMonthlyBillPaidForm } from '@/components/business/agent-monthly-billing/AgentMonthlyBillForms';
import { AdminOrderFeeEditor } from '@/components/business/order/AdminOrderFeeEditor';
import { EditOrderForm } from '@/components/business/order/EditOrderForm';
import { OrderCancellationRequestForm } from '@/components/business/order/OrderCancellationRequestForm';
import { OrderChangeRequestForm } from '@/components/business/order/OrderChangeRequestForm';
import { OrderPricingReviewForm } from '@/components/business/order/OrderPricingReviewForm';
import { ReworkOrderForm } from '@/components/business/order/ReworkOrderForm';
import { CompletionRegistrationForm } from '@/components/business/production/CompletionRegistrationForm';
import { OperationReportForm, ProgressReportForm } from '@/components/business/production/OperationReportForm';
import { ProductionDispatchForm } from '@/components/business/production/ProductionDispatchForm';
import { ProductionFactReviewForm } from '@/components/business/production/ProductionFactReviewForm';
import { ProductionWageForm } from '@/components/business/production/ProductionWageForm';
import { ReportDisputeForm, ReportDisputeReviewForm } from '@/components/business/production/ReportDisputeForms';
import { TaskDisputeAdminPanel } from '@/components/business/production/TaskDisputeAdminPanel';
import { TaskDisputePanel } from '@/components/business/production/TaskDisputePanel';
import { WorkerQuickComplete } from '@/components/business/production/WorkerQuickComplete';
import { CustomerPricingSectionDraftForm } from '@/components/business/rules/pricing/CustomerPricingSectionDraftForm';
import { PieceworkPriceBookForm } from '@/components/business/salary/PieceworkPriceBookForm';

const pricingPreview = {
  orderId: 'order-1', orderNo: 'GD-1', orderRevision: 1, priceRevision: 1,
  currentProcessingAmount: '170.00', currentPackagingAmount: '10.00', currentTotalAmount: '180.00',
  processingPriceBook: null, logisticsPriceBook: null, items: [], packagingGroups: [], shipments: [],
  orderCharges: [{ chargeId: 'plate', businessKey: 'ORDER:PLATE_MAKING_FEE:PENDING', categoryCode: 'PLATE_MAKING_FEE',
    description: '制烫金版费', complete: false, errors: ['待确认'], suggestedAmount: null, currentAmount: null, currentReason: null }],
};
const plannedJob = { id: 'job', revision: 2, workerName: '王师傅', quantity: '1000', requestedQty: null, requestReason: null, status: 'PENDING' };
const draftBook = { id: 'draft', version: 2, effectiveFrom: '', effectiveTo: '', updatedAt: '2026-09-28T00:00:00.000Z', status: 'DRAFT' as const,
  workerId: null, useUnifiedRates: false, sourceName: '依据', publishNote: '说明', cancelledAt: '', cancelReason: '', rules: [] };

const click = (name: string | RegExp) => page.getByRole('button', { name, exact: typeof name === 'string' }).click();
const fill = (name: string | RegExp, value: string) => page.getByLabelText(name).fill(value);
const pick = (name: string | RegExp, value: string) => page.getByLabelText(name).selectOptions(value);
const SAVED = { status: 'success', message: '已保存', ok: true, orderId: 'new-order', totalAmount: '200.00', processingAmount: '170.00',
  packagingAmount: '10.00', priceRevision: 2, reportId: 'report', amount: '1.00', idempotentReplay: false };

type Scenario = {
  name: string; form: () => ReactNode; enter: () => Promise<void>; send: () => Promise<void>;
  /** 提交内容中必须带上的请求编号。 */
  key?: string;
};
const pricing: Scenario = {
  name: '核价', form: () => <OrderPricingReviewForm orderId="order-1" />,
  enter: async () => { await fill(/确认金额/, '45.50'); await fill(/定价依据/, '按实际制版成本'); },
  send: () => page.elementLocator(document.querySelector('[data-slot="pricing-submit"]')!).click(),
};
const credit: Scenario = {
  name: '账单抵扣', key: 'credit-key',
  form: () => <CreateAgentMonthlyBillCreditForm submitAction={submit} resumeAction={submit} unfinishedCredits={[]} sourceItemId="item"
    sourceAmount="100.00" initialIdempotencyKey="credit-key" canCredit />,
  enter: async () => { await fill(/^抵扣金额/, '35.00'); await fill('原因', '多收运费'); }, send: () => click('录入抵扣'),
};
const completion: Scenario = {
  name: '师傅上报数量', form: () => <CompletionRegistrationForm admin={false} today="2026-12-31" job={plannedJob} />,
  enter: async () => { await page.getByText('实际数量与计划不一致？上报数量').click(); await fill('实际完成数量', '500'); await fill('数量修改原因', '纸张不够'); },
  send: () => click('提交数量审批'),
};
const change: Scenario = {
  name: '改单申请', form: () => <OrderChangeRequestForm orderId="order-1" expectedRevision={1} expectedWorkOrderVersion={1} items={[]} catalogProducts={[]} promisedDate="2026-12-31" />,
  enter: async () => { await fill(/新的承诺交期/, '2027-01-05'); await fill('修改原因', '客户推迟'); }, send: () => click('提交修改申请'),
};
const adminDispute: Scenario = {
  name: '任务异议回复',
  form: () => <TaskDisputeAdminPanel disputes={[{ id: 'dispute', status: 'PENDING', reason: '计件金额需要核对', resolution: null, resolvedAt: null, createdAt: new Date('2026-12-30T02:00:00Z'),
    workerName: '王师傅', resolvedByName: null, task: { id: 'task', itemFigure: 1, itemName: '礼盒', craftName: '烫金', plannedQty: 50, completedQty: 22, pieceworkAmount: '1.23' } }]} />,
  enter: () => fill('处理回复', '按工序数量复核'), send: () => click('驳回异议'),
};
const scenarios: Scenario[] = [
  pricing, credit, completion, change,
  { name: '师傅一键完成', form: () => <WorkerQuickComplete job={{ id: 'job', revision: 2, plannedQty: '1000' }} />,
    enter: () => click('完成生产'), send: () => click('确认完成 1000 个') },
  { name: '扫码报工', key: 'batch:3', form: () => <OperationReportForm operationId="op" payrollRevision={0} rateKey="rate" idempotencyKey="batch:3" remainingQty="1000" workOrderProgressRemainingQty="1000" />,
    enter: async () => { await fill('本次合格完成数', '100'); await fill('本次工单件数进度', '90'); await fill('不良数', '3'); },
    send: async () => { await click('提交扫码报工'); await click('确认报工'); } },
  { name: '进度报工', key: 'batch:3', form: () => <ProgressReportForm progressStepId="step" idempotencyKey="batch:3" remainingQty="1000" />,
    enter: () => fill('本次合格完成数', '100'), send: async () => { await click('提交扫码报工'); await click('确认报工'); } },
  { name: '报工问题', form: () => <ReportDisputeForm reportId="report" />, enter: () => fill('问题说明', '数量少记了一百个'), send: () => click('提交问题') },
  { name: '报工问题回复', form: () => <ReportDisputeReviewForm disputeId="dispute" />, enter: () => fill('处理回复', '已经核对数量'), send: () => click('确认已解决') },
  { name: '任务异议', form: () => <TaskDisputePanel taskId="task" disputes={[]} />, enter: () => fill('异议原因', '计件金额需要核对'), send: () => click('提交异议') },
  { name: '取消申请', form: () => <OrderCancellationRequestForm orderId="order-1" expectedRevision={1} expectedWorkOrderVersion={1} />,
    enter: () => fill('取消原因', '客户取消'), send: () => click('提交取消申请') },
  { name: '重做单', form: () => <ReworkOrderForm actorId="admin" sourceOrderId="order-1" items={[{ id: 'item', sequence: 1, fig: 1, name: '红包', quantity: 500, crafts: [] }]} />,
    enter: async () => { await fill('详细原因', '运输受潮'); await page.getByRole('checkbox', { name: /选择重做款式 1/ }).click(); },
    send: async () => { await click('创建重做单（1 款）'); await click('创建重做单'); } },
  { name: '编辑工单', form: () => <EditOrderForm orderId="order-1" expectedEditVersion={4} fieldset="FULL" initial={{ customName: '礼盒', receiverAddress: '佛山市测试路 1 号', expressCode: null,
    packageRequirement: '每袋十个', remark: '原备注', promisedDate: '2026-12-31', isUrgent: false }} />, enter: () => fill('包装补充说明', '每袋二十个'), send: () => click('保存') },
  { name: '确认账单', key: 'confirm-key', form: () => <ConfirmAgentMonthlyBillForm submitAction={submit} initialIdempotencyKey="confirm-key" reviewToken="token" />,
    enter: async () => undefined, send: () => click('确认账单') },
  { name: '账单收款', key: 'paid-key', form: () => <MarkAgentMonthlyBillPaidForm submitAction={submit} initialIdempotencyKey="paid-key" lockedAmount="100.00" />,
    enter: async () => { await fill('收款方式', '转账'); await fill('流水号', 'A-1'); }, send: () => click('标记已收') },
  { name: '安排生产', form: () => <ProductionDispatchForm actorId="admin" orders={[{ id: 'order-1', name: '礼盒', revision: 1, version: 1, tasks: [{ key: 'foil', label: '局部烫金',
    quantity: '1000', workerId: '', locked: false, styles: [], options: [{ id: 'worker', name: '王师傅' }] }] }]} />,
    enter: async () => { await page.getByRole('combobox').selectOptions('worker'); await click('核对排单'); }, send: () => click('发布排单') },
  { name: '登记提成', form: () => <ProductionWageForm jobId="job" owner={{ id: 'owner', name: '王师傅' }} wages={[]} workers={[]} />,
    enter: async () => { await fill('王师傅最终提成（元）', '90'); await fill('金额依据', '协商'); await click('核对提成'); }, send: () => click('登记提成') },
  { name: '未生产依据', form: () => <ProductionFactReviewForm jobId="job" jobRevision={1} reviewRevision={1} mode="UNPRODUCED" />,
    enter: async () => { await fill('核对依据', '现场核实'); await page.getByRole('checkbox').click(); }, send: () => click('记录未生产依据') },
  { name: '新建账号', form: () => <AccountForm mode="create" action={submit} />,
    enter: async () => { await fill(/^用户名/, 'new-user'); await fill(/^初始密码/, 'pass-123456'); await fill(/^姓名/, '新同事'); }, send: () => click('创建账号') },
  { name: '编辑全部收费', form: () => <AdminOrderFeeEditor orderId="order-1" />,
    enter: async () => { await click('编辑全部收费'); await fill(/收费金额/, '45.50'); await fill(/定价依据/, '协商'); }, send: () => click('保存收费') },
  { name: '计件工价', form: () => <PieceworkPriceBookForm books={[draftBook]} now="2026-12-31T00:00:00.000Z" />, enter: () => fill('调价依据', '年度调价'), send: () => click('保存草稿') },
  { name: '客户调价草稿', form: () => <CustomerPricingSectionDraftForm draftVersion="draft:1" saveAction={submit}><Input aria-label="单价" name="price" defaultValue="0.1" /></CustomerPricingSectionDraftForm>,
    enter: () => fill('单价', '0.35'), send: () => click('保存调价草稿') },
  // 以下场景改动下拉框、日期、单选和复选等有默认值的控件。
  { name: '生成月账单', form: () => <GenerateAgentMonthlyBillsForm defaultPeriod="2026-12" />, enter: () => fill('结算发生月', '2026-11'), send: () => click('生成或更新草稿') },
  adminDispute,
  { name: '账单补收', key: 'credit-key', form: credit.form,
    enter: async () => { await page.getByRole('radio', { name: /补收/ }).click(); await fill(/补收金额/, '12.00'); await fill('原因', '少收运费'); }, send: () => click('录入补收') },
  { name: '编辑工单的交期和急单', form: () => <EditOrderForm orderId="order-1" expectedEditVersion={4} fieldset="FULL" initial={{ customName: '礼盒', receiverAddress: '佛山市测试路 1 号',
    expressCode: 'ZTO', packageRequirement: '每袋十个', remark: '原备注', promisedDate: '2026-12-31', isUrgent: false }} />,
    enter: async () => { await fill('承诺交期', '2027-01-05'); await fill('快递代码', 'YTO'); await fill('工单备注', '改后备注'); await page.getByRole('checkbox', { name: '标记为急单' }).click(); },
    send: () => click('保存') },
  { name: '新建师傅账号', form: () => <AccountForm mode="create" action={submit} />,
    enter: async () => {
      await fill(/^用户名/, 'new-worker'); await fill(/^初始密码/, 'pass-123456'); await fill(/^姓名/, '新师傅');
      await pick('角色', 'WORKER'); await pick('岗位类型', 'MACHINE'); await pick('主机型', 'WINDMILL'); await pick('用工类型', 'PART_TIME');
      await fill('入职日期', '2026-11-01'); await fill(/^离职日期/, '2027-02-01');
    }, send: () => click('创建账号') },
  { name: '补登记完成', form: () => <CompletionRegistrationForm admin today="2026-12-31" job={{ ...plannedJob, settledWorkDates: ['2026-12-20'],
    items: [{ id: 'a', name: '福字款', quantity: '600' }, { id: 'b', name: '喜字款', quantity: '400' }] }} />,
    enter: async () => {
      await fill('完成数量', '900'); await fill('实际生产日期', '2026-12-20'); await fill('福字款', '500'); await fill('核定或补登记说明', '现场核实');
      await page.getByRole('checkbox', { name: /原日工资已结算/ }).click();
    }, send: () => click('补登记完成') },
  { name: '核定历史生产', form: () => <CompletionRegistrationForm admin today="2026-12-31" job={{ ...plannedJob, historical: true, reviewRevision: 1, hasLaterProduction: true }} />,
    enter: async () => { await fill('核定或补登记说明', '现场核实'); await page.getByRole('checkbox', { name: /额外实际生产/ }).click(); }, send: () => click('核定历史生产') },
  { name: '驳回数量申请', form: () => <CompletionRegistrationForm admin today="2026-12-31" job={{ ...plannedJob, status: 'REQUESTED', requestedQty: '500', requestReason: '纸张不够' }} />,
    enter: async () => { await fill('核定或补登记说明', '没有生产'); await page.getByRole('checkbox', { name: /没有实际生产/ }).click(); }, send: () => click('驳回数量申请') },
  { name: '计入后续登记', form: () => <ProductionFactReviewForm jobId="job" jobRevision={1} reviewRevision={1} mode="INCLUDED_LATER" quantity="1000" laterJobs={[{ id: 'later', label: '12 月 20 日登记' }]} />,
    enter: async () => { await pick('关联后续生产登记', 'later'); await fill('全部已包含的实际数量', '900'); await fill('原实际生产日期', '2026-12-20'); await fill('核对依据', '现场核实'); await page.getByRole('checkbox').click(); },
    send: () => click('确认已计入后续登记') },
  { name: '协作师傅提成', form: () => <ProductionWageForm jobId="job" owner={{ id: 'owner', name: '王师傅' }} workers={[{ id: 'helper', name: '李师傅' }]}
    wages={[{ workerId: 'fixed', name: '张师傅', amount: '10.00', revision: 1, corrected: true }]} />,
    enter: async () => {
      await fill('王师傅最终提成（元）', '90'); await page.getByRole('checkbox', { name: /重新参加/ }).click(); await click('添加协作师傅提成');
      await pick('参与师傅 3', 'helper'); await fill('李师傅最终提成（元）', '20'); await fill('金额依据', '协商'); await click('核对提成');
    }, send: () => click('登记提成') },
  { name: '改单的款式和类别', form: () => <OrderChangeRequestForm orderId="order-1" expectedRevision={1} expectedWorkOrderVersion={1} catalogProducts={[]} promisedDate="2026-12-31"
    items={[{ id: 'item', sequence: 1, fig: 1, name: '红包', quantity: 500, productId: null, pricingRoute: 'CUSTOM_SINGLE_FLAT_FOIL', specification: null, paperType: null, paperWeightGsm: null, foilColors: [] }]} />,
    enter: async () => { await page.getByRole('checkbox', { name: /选择款式 1/ }).click(); await page.getByRole('spinbutton', { name: '数量' }).fill('800'); await pick('修改类别', 'OTHER'); await fill('修改原因', '客户加单'); },
    send: () => click('提交修改申请（1 款）') },
  { name: '重做单的原因类型和工艺', form: () => <ReworkOrderForm actorId="admin" sourceOrderId="order-1" items={[{ id: 'item', sequence: 1, fig: 1, name: '红包', quantity: 500, crafts: [{ id: 'foil', name: '烫金', isOutsource: false }] }]} />,
    enter: async () => { await pick('重做原因类型', 'LOGISTICS_DAMAGE'); await fill('详细原因', '运输受潮'); await page.getByRole('checkbox', { name: /选择重做款式 1/ }).click();
      await fill(/重做数量/, '300'); await page.getByRole('checkbox', { name: '重做工艺：烫金' }).click(); },
    send: async () => { await click('创建重做单（1 款）'); await click('创建重做单'); } },
  { name: '计件工价的生效时间', form: () => <PieceworkPriceBookForm books={[draftBook]} now="2026-12-31T00:00:00.000Z" />,
    enter: async () => { await fill('调整说明（发布时至少两字）', '新年调价'); await pick('生效方式', 'scheduled'); await fill('生效时间', '2027-01-05T08:00'); }, send: () => click('保存草稿') },
  { name: '个人工价的模式', form: () => <PieceworkPriceBookForm books={[{ ...draftBook, useUnifiedRates: true }]} now="2026-12-31T00:00:00.000Z" personal={{ workerId: 'worker', lane: 'PACKING', canEdit: true, unifiedBooks: [] }} />,
    enter: async () => { await pick('工价模式', 'false'); await fill('调整说明（发布时至少两字）', '新年调价'); }, send: () => click('保存草稿') },
  { name: '补计入后续账单', form: () => <CreateAgentMonthlyBillCreditForm submitAction={submit} resumeAction={submit} unfinishedCredits={[{ creditId: 'c', summary: '抵扣 ¥ 5.00', reason: '多收运费' }]} sourceItemId="item"
    sourceAmount="100.00" initialIdempotencyKey="credit-key" canCredit />, enter: async () => undefined, send: () => click('计入后续账单') },
];

let host: HTMLDivElement;
let root: Root;
/** 取出提交内容，用于比对重试与首次提交是否一致。 */
const sent = (index: number): unknown => {
  const value: unknown = mocks.submit.mock.calls[index]![0];
  return value instanceof FormData ? [...value.entries()] : value;
};
const mount = (node: ReactNode) => flushSync(() => root.render(<ErrorBoundary><p>页面其余内容</p>{node}</ErrorBoundary>));
/**
 * Next 自带的 React 在提交结束后重置表单时会触发 onReset；本测试使用的 react-dom 在提交阶段停用了事件。
 * 这里按前者的行为调用表单的 onReset。真实页面由 tests/e2e/submission-recovery.spec.ts 覆盖。
 */
function resetLikeNext() {
  const nativeReset = HTMLFormElement.prototype.reset;
  vi.spyOn(HTMLFormElement.prototype, 'reset').mockImplementation(function (this: HTMLFormElement) {
    const key = Object.keys(this).find((name) => name.startsWith('__reactProps$'));
    const props = (this as unknown as Record<string, { onReset?: (event: { preventDefault: () => void }) => void }>)[key!];
    this.addEventListener('reset', (event) => props?.onReset?.(event), { once: true });
    nativeReset.call(this);
  });
}
/** 页面上每个可填写控件当前显示的内容。 */
const controls = () => [...host.querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>('input:not([type=hidden]), select, textarea')]
  .map((control) => [control.labels?.[0]?.textContent ?? control.getAttribute('aria-label') ?? control.name, control.value, 'checked' in control && control.checked]);
const sessionResponse = (body: unknown) => vi.spyOn(window, 'fetch').mockImplementation(async () => Response.json(body));

beforeEach(() => {
  vi.resetAllMocks();
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  mocks.preview.mockResolvedValue({ status: 'success', preview: pricingPreview });
  localStorage.clear();
  resetLikeNext();
  host = document.createElement('div');
  host.className = 'admin-viewport p-4';
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => { flushSync(() => root.unmount()); host.remove(); vi.restoreAllMocks(); });

describe('提交没有收到处理结果', () => {
  it.each(scenarios)('$name：内容保留，再次提交的内容和编号不变，成功后正常结束', async ({ form, enter, send, key }) => {
    sessionResponse({ user: { id: 'admin' } });
    mocks.submit.mockRejectedValueOnce(new TypeError('Failed to fetch')).mockResolvedValueOnce(SAVED);
    mount(form());
    await enter();
    const entered = controls();
    await send();
    await expect.element(page.getByText(/没有收到处理结果，内容已保留。可能已经保存，请先核对再重试/)).toBeVisible();
    expect(controls()).toEqual(entered);
    await expect.element(page.getByText('页面其余内容')).toBeVisible();
    await expect.element(page.getByRole('link', { name: '在新标签页打开登录页' })).toHaveAttribute('target', '_blank');

    await send();
    await expect.poll(() => mocks.submit.mock.calls.length).toBe(2);
    expect(sent(1)).toEqual(sent(0));
    if (key) expect(new Map(sent(1) as [string, string][]).get('idempotencyKey')).toBe(key);
    await expect.element(page.getByText(/没有收到处理结果/)).not.toBeInTheDocument();
  });

  it.each([pricing, credit, completion, change, adminDispute])('$name：登录已过期时提示重新登录并保留内容', async ({ form, enter, send }) => {
    sessionResponse(null);
    mocks.submit.mockRejectedValueOnce(new Error('An unexpected response was received from the server.')).mockResolvedValueOnce(SAVED);
    mount(form());
    await enter();
    await send();
    await expect.element(page.getByText(/登录已过期，内容已保留/)).toBeVisible();
    await expect.element(page.getByRole('link', { name: '在新标签页打开登录页' })).toHaveAttribute('href', '/login');
    await send();
    await expect.poll(() => mocks.submit.mock.calls.length).toBe(2);
    expect(sent(1)).toEqual(sent(0));
  });
});

it('核价内容读取失败时可以重新加载', async () => {
  sessionResponse({ user: { id: 'admin' } });
  mocks.preview.mockRejectedValueOnce(new TypeError('Failed to fetch'));
  mount(pricing.form());
  await expect.element(page.getByText(/没有读取到最新内容/)).toBeVisible();
  await click('重新加载');
  await expect.element(page.getByLabelText(/确认金额/)).toBeVisible();
});

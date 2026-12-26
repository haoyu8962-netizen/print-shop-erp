import { useEffect, useState } from 'react';
import { Input } from '@/components/ui/input';
import { flushSync } from 'react-dom';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Button } from '@/components/ui/button';
import { page } from 'vitest/browser';
import { createOrderSchema } from '@/lib/auth/schemas';
import type { OrderFormProps } from '../OrderForm';
import '@/app/globals.css';

vi.mock('next/image', () => ({ default: ({ alt }: { alt: string }) => <span>{alt}</span> }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }) }));
vi.mock('@/actions/order', () => ({ createOrderAction: vi.fn(), submitOrderAction: vi.fn(), readOrderSubmissionResultAction: vi.fn(), findCreatedOrdersAction: vi.fn().mockResolvedValue([]) }));
vi.mock('@/actions/create-order-quote', () => ({ quoteExternalCreateOrderAction: vi.fn(), quoteSampleOrderAction: vi.fn() }));
vi.mock('@/actions/workbench', () => ({ quoteWorkbenchItemAction: vi.fn() }));
vi.mock('@/actions/design-upload', () => ({ deleteOrderItemDesignAction: vi.fn(), recordDesignUploadAction: vi.fn(), signDesignUploadAction: vi.fn() }));
const fixtureMounts = new Map<string, number>();
vi.mock('@/components/business/order/OrderForm', () => ({
  OrderForm: function Fixture(props: OrderFormProps) {
    useEffect(() => {
      fixtureMounts.set(props.submissionId!, (fixtureMounts.get(props.submissionId!) ?? 0) + 1);
    }, [props.submissionId]);
    const [name, setName] = useState(props.initialEditor?.values.customName ?? '');
    const [busy, setBusy] = useState(false);
    const { registerEditor, active = true } = props;
    useEffect(() => {
      if (!active) return;
      registerEditor?.({ canLeave: !busy, discardDraft: () => null, capture: () => ({ values: createOrderSchema.parse({
        customName: name, customerRef: null, receiverName: null, receiverPhone: null, receiverAddress: '测试收货地址', expressCode: null, packageRequirement: null, remark: null, items: [{ name: '设计', quantity: 100, crafts: ['foil'], productId: 'product', pricingRoute: 'STOCK_BLANK', paperType: '红卡', paperWeightGsm: 160, specification: '大号封', remark: null, foilTechnique: 'FLAT', hasLocalFoil: true, frontFoilColors: ['亚金'] }],
      }), files: [] }) });
      return () => registerEditor?.(null);
    }, [registerEditor, active, name, busy]);
    const result = { orderId: `order-${props.submissionId}`, orderNo: `GD-${name}`, intent: 'submit' as const };
    return <div>
      <Input aria-label="模拟工单名称" value={name ?? ''} onChange={(event) => setName(event.target.value)} />
      <Button onClick={() => setBusy(true)}>开始上传</Button>
      <Button onClick={() => { props.lifecycle?.onCreated(result); setBusy(true); }}>模拟已创建但上传失败</Button>
      <Button onClick={() => { props.lifecycle?.onCreated(result); props.lifecycle?.onCompleted(result); }}>模拟创建完成</Button>
      <span>{props.submissionId}</span>
    </div>;
  },
}));
import { findCreatedOrdersAction } from '@/actions/order';
import { OrderCreationWorkspace } from '../OrderCreationWorkspace';
import { orderDraftKey } from '../order-draft-store';
import { serializeLocalOrderFormDraft } from '../order-form-local-draft';
let host: HTMLDivElement;
let root: Root;
const props: OrderFormProps = { crafts: [], products: [], externalSalesAccounts: [], draftScope: 'workspace-test' };
function mount() { flushSync(() => root.render(<OrderCreationWorkspace {...props} />)); }
beforeEach(() => {
  sessionStorage.clear(); localStorage.clear(); fixtureMounts.clear();
  host = document.createElement('div'); document.body.append(host); root = createRoot(host); mount();
});
afterEach(() => { flushSync(() => root.unmount()); host.remove(); sessionStorage.clear(); });

it('preserves pending edits across switching, removal and undo', async () => {
  await page.getByLabelText('模拟工单名称').fill('第一单');
  await page.getByRole('button', { name: '＋ 添加工单' }).click();
  await page.getByLabelText('模拟工单名称').fill('第二单');
  await page.getByRole('button', { name: '工单 1', exact: true }).click();
  await expect.element(page.getByLabelText('模拟工单名称')).toHaveValue('第一单');
  await page.getByRole('button', { name: '移除当前工单' }).click();
  await expect.element(page.getByLabelText('模拟工单名称')).toHaveValue('第二单');
  await page.getByRole('button', { name: '撤销移除' }).click();
  await expect.element(page.getByLabelText('模拟工单名称')).toHaveValue('第一单');
});

it('单张工单提交成功后同步完成进度，并保留表单内的成功页', async () => {
  await page.getByRole('button', { name: '模拟已创建但上传失败' }).click();
  await expect.element(page.getByText('已完成 0 / 1 张')).toBeVisible();
  await expect.element(page.getByRole('button', { name: '工单 1 · 已保存' })).toBeVisible();

  await page.getByRole('button', { name: '模拟创建完成' }).click();
  await expect.element(page.getByText('已完成 1 / 1 张')).toBeVisible();
  await expect.element(page.getByRole('button', { name: '工单 1 · 已完成' })).toBeVisible();
  expect(document.querySelectorAll('[data-order-form-host]')).toHaveLength(1);
  expect(sessionStorage.getItem('order-creation-batch:v1:workspace-test:new')).toBeNull();
});

it('locks switching after creation failure and recovers a link to the existing order on reload', async () => {
  await page.getByLabelText('模拟工单名称').fill('已保存');
  await page.getByRole('button', { name: '＋ 添加工单' }).click();
  await page.getByRole('button', { name: '模拟已创建但上传失败' }).click();
  await expect.element(page.getByRole('button', { name: '工单 1', exact: true })).toBeDisabled();
  flushSync(() => root.unmount()); root = createRoot(host); mount();
  await page.getByRole('button', { name: '工单 2 · 已保存', exact: true }).click();
  await expect.element(page.getByRole('heading', { name: '工单已保存，请继续完善' })).toBeVisible();
  await expect.element(page.getByRole('link', { name: '查看工单', exact: true })).toHaveAttribute('href', expect.stringContaining('/orders/order-'));
  await expect.element(page.getByRole('button', { name: '模拟创建完成' })).not.toBeInTheDocument();
});

it('retains earlier success when a later order fails, and resumes the remaining order', async () => {
  await page.getByLabelText('模拟工单名称').fill('第一单');
  await page.getByRole('button', { name: '＋ 添加工单' }).click();
  await page.getByLabelText('模拟工单名称').fill('第二单');
  await page.getByRole('button', { name: '工单 1', exact: true }).click();
  await page.getByRole('button', { name: '模拟创建完成' }).click();
  await expect.element(page.getByRole('button', { name: '工单 1 · 已完成' })).toBeVisible();
  await expect.element(page.getByLabelText('模拟工单名称')).toHaveValue('第二单');
  await page.getByRole('button', { name: '模拟已创建但上传失败' }).click();
  await expect.element(page.getByRole('button', { name: '工单 1 · 已完成' })).toBeDisabled();
  await page.getByRole('button', { name: '模拟创建完成' }).click();
  await expect.element(page.getByText('已完成 2 / 2 张')).toBeVisible();
});


it('starts a new batch after recovering ten saved orders without deleting server orders', async () => {
  const saved = Array.from({ length: 10 }, (_, index) => ({ id: crypto.randomUUID(),
    created: { orderId: `saved-${index}`, orderNo: `GD-${index}`, intent: 'submit' }, done: index > 0 }));
  sessionStorage.setItem('order-creation-batch:v1:workspace-test:new', JSON.stringify(saved));
  flushSync(() => root.unmount()); root = createRoot(host); mount();
  await expect.element(page.getByRole('button', { name: '＋ 添加工单' })).toBeDisabled();
  await expect.element(page.getByText('本批已达 10 张，全部保存后可开始新一批。')).toBeVisible();
  await page.getByRole('button', { name: '开始新一批', exact: true }).click();
  await expect.element(page.getByLabelText('模拟工单名称')).toHaveValue('');
  await expect.element(page.getByRole('button', { name: '工单 1', exact: true })).toBeVisible();
  const next = JSON.parse(sessionStorage.getItem('order-creation-batch:v1:workspace-test:new')!);
  expect(next).toHaveLength(1);
  expect(saved.some((entry) => entry.id === next[0].id)).toBe(false);
});

it('keeps unsaved work when the batch is full', async () => {
  for (let index = 1; index < 10; index++) await page.getByRole('button', { name: '＋ 添加工单' }).click();
  await page.getByLabelText('模拟工单名称').fill('尚未保存');
  await expect.element(page.getByRole('button', { name: '＋ 添加工单' })).toBeDisabled();
  await expect.element(page.getByRole('button', { name: '开始新一批', exact: true })).not.toBeInTheDocument();
  await expect.element(page.getByLabelText('模拟工单名称')).toHaveValue('尚未保存');
});

it('keeps each order form mounted while switching, with only the active form in the document', async () => {
  await page.getByLabelText('模拟工单名称').fill('第一单');
  await page.getByRole('button', { name: '＋ 添加工单' }).click();
  await expect.element(page.getByLabelText('模拟工单名称')).toHaveValue('');
  await page.getByLabelText('模拟工单名称').fill('第二单');
  await page.getByRole('button', { name: '工单 1', exact: true }).click();
  await expect.element(page.getByLabelText('模拟工单名称')).toHaveValue('第一单');
  await page.getByRole('button', { name: '工单 2', exact: true }).click();
  await expect.element(page.getByLabelText('模拟工单名称')).toHaveValue('第二单');
  await page.getByRole('button', { name: '工单 1', exact: true }).click();
  await expect.element(page.getByLabelText('模拟工单名称')).toHaveValue('第一单');
  expect(document.querySelectorAll('input[aria-label="模拟工单名称"]')).toHaveLength(1);
  expect(document.querySelectorAll('[data-order-form-host]')).toHaveLength(1);
  expect([...fixtureMounts.values()]).toEqual([1, 1]);
});

const account = { scope: 'workspace-test', pricingScope: 'internal' as const };
const draftKey = (id: string) => orderDraftKey(account, { entryId: id });

const sessionKey = 'order-creation-batch:v1:workspace-test:new';

/** 没有会话记录时重新打开建单页，相当于换了一个标签页；给出会话记录时相当于原标签页。 */
function reopenWithDrafts(drafts: Array<{ id: string; name: string; minute?: number; started?: boolean }>, session?: object[]) {
  flushSync(() => root.unmount());
  sessionStorage.clear(); localStorage.clear();
  if (session) sessionStorage.setItem(sessionKey, JSON.stringify(session));
  for (const { id, name, minute = 0, started } of drafts) {
    localStorage.setItem(draftKey(id), serializeLocalOrderFormDraft({
      customName: name, additionalShipments: [], packagingGroups: [],
      items: [{ pricingRoute: 'STOCK_BLANK', crafts: [], frontFoilColors: [], backFoilColors: [], foilColors: [], printColors: [] }],
    }, 'internal', new Date(Date.UTC(2026, 11, 1, 8, minute)), { submissionId: id, ...(started ? { submissionStarted: true } : {}) })!);
  }
  root = createRoot(host); mount();
}

it('找到上次已建的工单时给出原工单，并可用本机草稿另建或清除草稿', async () => {
  const [created, unfinished] = [crypto.randomUUID(), crypto.randomUUID()];
  vi.mocked(findCreatedOrdersAction).mockResolvedValue([{ submissionId: created, orderId: 'order-9', orderNo: 'GD-9' }]);
  reopenWithDrafts([{ id: created, name: '已建', started: true }, { id: unfinished, name: '未建', minute: 1 }]);
  await expect.element(page.getByRole('button', { name: '工单 1 · 已保存', exact: true })).toBeVisible();
  expect(findCreatedOrdersAction).toHaveBeenCalledWith([created]);
  // 未建的草稿仍用原编号继续填写。
  await expect.element(page.getByText(unfinished, { exact: true })).toBeVisible();
  await page.getByRole('button', { name: '工单 1 · 已保存', exact: true }).click();
  await expect.element(page.getByRole('link', { name: '查看工单', exact: true })).toHaveAttribute('href', '/orders/order-9');

  await page.getByRole('button', { name: '用本机草稿另建工单', exact: true }).click();
  await expect.element(page.getByRole('button', { name: '工单 1', exact: true })).toHaveAttribute('aria-pressed', 'true');
  const [first] = JSON.parse(sessionStorage.getItem('order-creation-batch:v1:workspace-test:new')!);
  expect(first.id).not.toBe(created);
  expect(localStorage.getItem(draftKey(created))).toBeNull();
  expect(JSON.parse(localStorage.getItem(draftKey(first.id))!)).toMatchObject({ submissionId: first.id, values: { customName: '已建' } });

  reopenWithDrafts([{ id: created, name: '已建', started: true }]);
  await page.getByRole('button', { name: '清除本机草稿', exact: true }).click();
  const dialog = page.getByRole('alertdialog');
  await expect.element(dialog).toHaveTextContent('工单 GD-9 保持不变。');
  expect(localStorage.getItem(draftKey(created))).not.toBeNull();
  await dialog.getByRole('button', { name: '清除本机草稿', exact: true }).click();
  await expect.element(page.getByRole('button', { name: '用本机草稿另建工单', exact: true })).not.toBeInTheDocument();
  await expect.element(page.getByRole('link', { name: '查看工单', exact: true })).toBeVisible();
  expect(localStorage.getItem(draftKey(created))).toBeNull();
});

it('核对失败时照常恢复草稿，建单编号不变', async () => {
  const id = crypto.randomUUID();
  vi.mocked(findCreatedOrdersAction).mockRejectedValueOnce(new Error('网络中断'));
  reopenWithDrafts([{ id, name: '待核对', started: true }]);
  await expect.element(page.getByText(id, { exact: true })).toBeVisible();
  await expect.element(page.getByLabelText('模拟工单名称')).toBeVisible();
});

it('草稿超过一批时先恢复最近的十张，并说明还有多少张', async () => {
  const drafts = Array.from({ length: 12 }, (_, index) => ({ id: crypto.randomUUID(), name: `草稿 ${index}`, minute: index }));
  reopenWithDrafts(drafts);
  await expect.element(page.getByText('本机还有 2 张草稿未列出，完成本批后再次打开新建工单可继续恢复。')).toBeVisible();
  const restored = JSON.parse(sessionStorage.getItem('order-creation-batch:v1:workspace-test:new')!) as Array<{ id: string }>;
  expect(restored.map(({ id }) => id)).toEqual(drafts.slice(2).map(({ id }) => id));
  expect(drafts.every(({ id }) => localStorage.getItem(draftKey(id)))).toBe(true);
});

const savedIds = () => (JSON.parse(sessionStorage.getItem(sessionKey)!) as Array<{ id: string }>).map(({ id }) => id);
const createdEntry = (index: number, done: boolean) => ({ id: crypto.randomUUID(), done,
  created: { orderId: `saved-${index}`, orderNo: `GD-${index}`, intent: 'submit' } });
const namedDraft = (name: string, minute: number) => ({ id: crypto.randomUUID(), name, minute });

it('本标签页只有空白工单时恢复本机草稿', async () => {
  const draft = namedDraft('其他标签页留下', 0);
  reopenWithDrafts([draft], [{ id: crypto.randomUUID() }]);
  await expect.element(page.getByText(draft.id, { exact: true })).toBeVisible();
  expect(savedIds()).toEqual([draft.id]);
});

it('一批全部完成后在原标签页再次打开，继续恢复较早的草稿', async () => {
  const earlier = [namedDraft('较早甲', 0), namedDraft('较早乙', 1)];
  reopenWithDrafts(earlier, Array.from({ length: 10 }, (_, index) => createdEntry(index, true)));
  await expect.element(page.getByText(earlier[0].id, { exact: true })).toBeVisible();
  await expect.element(page.getByText('已完成 0 / 2 张')).toBeVisible();
  expect(savedIds()).toEqual(earlier.map(({ id }) => id));
});

it('本批还有未完成的工单时保留整批，其他草稿接在后面，放不下的说明数量', async () => {
  const own = namedDraft('本批草稿', 20);
  const others = Array.from({ length: 10 }, (_, index) => namedDraft(`其他 ${index}`, index));
  const [done, unfinished] = [createdEntry(0, true), createdEntry(1, false)];
  reopenWithDrafts([own, ...others], [done, unfinished, { id: crypto.randomUUID() }, { id: own.id }]);
  await expect.element(page.getByText(own.id, { exact: true })).toBeVisible();
  await expect.element(page.getByText('本机还有 3 张草稿未列出，完成本批后再次打开新建工单可继续恢复。')).toBeVisible();
  expect(savedIds()).toEqual([done.id, unfinished.id, own.id, ...others.slice(3).map(({ id }) => id)]);
});

it('本批已满时不再加入其他草稿', async () => {
  const own = Array.from({ length: 10 }, (_, index) => namedDraft(`本批 ${index}`, index));
  reopenWithDrafts([...own, namedDraft('其他', 20)], own.map(({ id }) => ({ id })));
  await expect.element(page.getByText('本机还有 1 张草稿未列出，完成本批后再次打开新建工单可继续恢复。')).toBeVisible();
  expect(savedIds()).toEqual(own.map(({ id }) => id));
});
